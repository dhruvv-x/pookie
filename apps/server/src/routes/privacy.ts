import { Router } from 'express';
import { z } from 'zod';
import { PRIVACY_LEVELS } from '@pookie/shared';
import { getAuth, requireAuth } from '../middleware/auth';
import { User } from '../models/User';
import type { AuthDeps } from '../services/auth';
import { notFound } from '../utils/errors';

const updatePrivacySchema = z.object({
  lastSeen: z.enum(PRIVACY_LEVELS).optional(),
  readReceipts: z.boolean().optional(),
  profilePhoto: z.enum(PRIVACY_LEVELS).optional(),
});

export function createPrivacyRouter(deps: AuthDeps): Router {
  const router = Router();
  router.use(requireAuth(deps));

  router.get('/privacy', async (req, res) => {
    const user = await User.findById(getAuth(req).userId).lean();
    if (!user) throw notFound('User not found');
    res.json({
      privacy: user.privacy ?? { lastSeen: 'contacts', readReceipts: true, profilePhoto: 'everyone' },
    });
  });

  router.patch('/privacy', async (req, res) => {
    const patch = updatePrivacySchema.parse(req.body);
    const update: Record<string, unknown> = {};
    if (patch.lastSeen !== undefined) update['privacy.lastSeen'] = patch.lastSeen;
    if (patch.readReceipts !== undefined) update['privacy.readReceipts'] = patch.readReceipts;
    if (patch.profilePhoto !== undefined) update['privacy.profilePhoto'] = patch.profilePhoto;

    const user = await User.findByIdAndUpdate(
      getAuth(req).userId,
      { $set: update },
      { new: true },
    ).lean();
    if (!user) throw notFound('User not found');
    res.json({ privacy: user.privacy });
  });

  router.get('/:id/presence', async (req, res) => {
    const target = await User.findById(req.params.id).lean();
    if (!target) throw notFound('User not found');
    const level = target.privacy?.lastSeen ?? 'contacts';
    if (level === 'nobody') {
      res.json({ online: false, lastSeen: null });
      return;
    }
    res.json({
      online: false,
      lastSeen: target.lastSeenAt ? new Date(target.lastSeenAt).toISOString() : null,
    });
  });

  return router;
}
