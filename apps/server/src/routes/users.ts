import { Router } from 'express';
import { lookupQuerySchema, objectIdSchema } from '@pookie/shared';
import type { LookupResponse } from '@pookie/shared';
import { getAuth, requireAuth } from '../middleware/auth';
import { makeLimiter } from '../middleware/rateLimit';
import type { AuthDeps } from '../services/auth';
import { listPublicDevices, publicPrekeyOf } from '../services/devices';
import { blockUser, listBlockedUsers, reportUser, unblockUser } from '../services/moderation';
import type { ModerationDeps } from '../services/moderation';
import { notFound } from '../utils/errors';

export function createUsersRouter(deps: AuthDeps, moderation?: Omit<ModerationDeps, 'users'>): Router {
  const router = Router();
  router.use(requireAuth(deps));

  // Contact discovery is an EXACT email match only. No prefix, substring or regex search,
  // and a per-user rate limit so the endpoint cannot be used to harvest addresses.
  const lookupLimit = makeLimiter('user-lookup', 10 * 60_000, 30, (req) => `u:${getAuth(req).userId}`);

  router.get('/lookup', lookupLimit, async (req, res) => {
    const { email } = lookupQuerySchema.parse(req.query);
    const user = await deps.users.findByEmail(email);
    if (!user) throw notFound('No user with that email');
    const devices = await deps.devices.listActive(user.id);
    const body: LookupResponse = {
      id: user.id,
      displayName: user.displayName,
      devices: devices.map((d) => ({
        id: d.id,
        deviceId: d.deviceId,
        platform: d.platform,
        identityKey: d.identityKey,
        signingKey: d.signingKey,
        identityKeySignature: d.identityKeySignature,
        ...publicPrekeyOf(d),
      })),
    };
    res.json(body);
  });

  // Phase 10: public device keys of one user (safety numbers, key-change detection). Public material only.
  const devicesLimit = makeLimiter('user-devices', 10 * 60_000, 120, (req) => `u:${getAuth(req).userId}`);

  router.get('/:id/devices', devicesLimit, async (req, res) => {
    const id = objectIdSchema.parse(req.params.id);
    res.json({ devices: await listPublicDevices(deps, id) });
  });

  // Phase 10b: block / report (PROTOCOL.md section 21). Registered only when the stores are provided.
  if (moderation) {
    const mod: ModerationDeps = { ...moderation, users: deps.users };
    const blockLimit = makeLimiter('user-block', 60_000, 30, (req) => `u:${getAuth(req).userId}`);
    const blockListLimit = makeLimiter('user-block-list', 60_000, 60, (req) => `u:${getAuth(req).userId}`);
    const reportLimit = makeLimiter('user-report', 60 * 60_000, 10, (req) => `u:${getAuth(req).userId}`);

    router.get('/blocked', blockListLimit, async (req, res) => {
      res.json({ users: await listBlockedUsers(mod, getAuth(req).userId) });
    });
    router.post('/:id/block', blockLimit, async (req, res) => {
      res.json(await blockUser(mod, getAuth(req).userId, objectIdSchema.parse(req.params.id)));
    });
    router.delete('/:id/block', blockLimit, async (req, res) => {
      res.json(await unblockUser(mod, getAuth(req).userId, objectIdSchema.parse(req.params.id)));
    });
    router.post('/:id/report', reportLimit, async (req, res) => {
      const result = await reportUser(mod, getAuth(req).userId, objectIdSchema.parse(req.params.id), req.body);
      res.status(201).json(result);
    });
  }

  return router;
}
