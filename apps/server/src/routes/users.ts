import { Router } from 'express';
import { lookupQuerySchema, objectIdSchema } from '@pookie/shared';
import type { LookupResponse } from '@pookie/shared';
import { getAuth, requireAuth } from '../middleware/auth';
import { makeLimiter } from '../middleware/rateLimit';
import type { AuthDeps } from '../services/auth';
import { listPublicDevices } from '../services/devices';
import { notFound } from '../utils/errors';

export function createUsersRouter(deps: AuthDeps): Router {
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

  return router;
}
