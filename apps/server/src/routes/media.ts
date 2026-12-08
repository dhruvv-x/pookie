import { createHash } from 'node:crypto';
import express, { Router } from 'express';
import { isValidObjectId } from 'mongoose';
import { LIMITS } from '@pookie/shared';
import { getAuth, requireAuth } from '../middleware/auth';
import { makeLimiter } from '../middleware/rateLimit';
import { Media } from '../models/Media';
import type { AuthDeps } from '../services/auth';
import type { BlobStore } from '../services/blobStore';
import { canAccessMedia, planMediaUpload } from '../services/mediaAccess';
import type { GroupStore } from '../stores/types';
import { badRequest, forbidden, notFound } from '../utils/errors';

export interface MediaDeps {
  blobs: BlobStore;
  groups: GroupStore;
  retentionDays: number;
}

/**
 * Encrypted media blobs (PROTOCOL section 8). The body is ciphertext produced on the device; the
 * file key and nonce travel inside the E2EE message, never here. Access is limited to
 * Media.allowedUsers = uploader + the chosen peer, or (group media) the uploader + every current member of Media.group.
 */
export function createMediaRouter(auth: AuthDeps, media: MediaDeps): Router {
  const router = Router();
  router.use(requireAuth(auth));

  const uploadLimiter = makeLimiter('media-upload', 60_000, 20, (req) => getAuth(req).userId);
  const downloadLimiter = makeLimiter('media-download', 60_000, 120, (req) => getAuth(req).userId);

  router.post(
    '/upload',
    uploadLimiter,
    express.raw({ type: 'application/octet-stream', limit: LIMITS.maxMediaBytes }),
    async (req, res) => {
      const ctx = getAuth(req);
      const peerId = typeof req.query.peerId === 'string' ? req.query.peerId : undefined;
      const groupId = typeof req.query.groupId === 'string' ? req.query.groupId : undefined;
      if (peerId !== undefined && !isValidObjectId(peerId)) throw badRequest('peerId is invalid');
      if (groupId !== undefined && !isValidObjectId(groupId)) throw badRequest('groupId is invalid');
      const body: unknown = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) throw badRequest('Empty upload');
      if (body.length > LIMITS.maxMediaBytes) throw badRequest('File too large');
      const plan = await planMediaUpload({ userId: ctx.userId, peerId, groupId, groups: media.groups, users: auth.users });

      const objectKey = await media.blobs.put(body);
      try {
        const doc = await Media.create({
          owner: ctx.userId,
          objectKey,
          size: body.length,
          status: 'complete',
          sha256: createHash('sha256').update(body).digest('hex'),
          allowedUsers: plan.allowedUsers,
          ...(plan.group ? { group: plan.group } : {}),
          expiresAt: new Date(Date.now() + media.retentionDays * 86_400_000),
        });
        res.status(201).json({ mediaId: String(doc._id), sizeBytes: body.length });
      } catch (err) {
        await media.blobs.delete(objectKey);
        throw err;
      }
    },
  );

  router.get('/:id', downloadLimiter, async (req, res) => {
    const ctx = getAuth(req);
    const id = String(req.params.id);
    if (!isValidObjectId(id)) throw notFound('Media not found');
    const doc = await Media.findById(id);
    if (!doc || doc.status !== 'complete') throw notFound('Media not found');
    if (!(await canAccessMedia(doc, ctx.userId, media.groups))) throw forbidden('No access to this media');
    const bytes = await media.blobs.get(doc.objectKey);
    if (!bytes) throw notFound('Media not found');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, no-store');
    if (doc.sha256) res.setHeader('X-Content-SHA256', doc.sha256);
    res.send(bytes);
  });

  return router;
}
