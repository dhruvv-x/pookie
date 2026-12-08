import { Router } from 'express';
import { deviceIdParamSchema, pushTokenSchema } from '@pookie/shared';
import type { DeviceInfo } from '@pookie/shared';
import { getAuth, requireAuth } from '../middleware/auth';
import { logoutDevice } from '../services/auth';
import { rotateSignedPrekey } from '../services/devices';
import type { AuthDeps } from '../services/auth';
import { notFound } from '../utils/errors';

export function createDevicesRouter(deps: AuthDeps): Router {
  const router = Router();
  router.use(requireAuth(deps));

  router.get('/', async (req, res) => {
    const auth = getAuth(req);
    const list = await deps.devices.listActive(auth.userId);
    const body: DeviceInfo[] = list.map((d) => ({
      id: d.id,
      deviceId: d.deviceId,
      name: d.name,
      platform: d.platform,
      lastSeenAt: d.lastSeenAt.toISOString(),
      createdAt: d.createdAt.toISOString(),
      current: d.id === auth.deviceDbId,
    }));
    res.json({ devices: body });
  });

  // Phase 6: the app registers its Expo push token. Only THIS device (taken from the JWT) can be changed.
  router.patch('/push-token', async (req, res) => {
    const { token } = pushTokenSchema.parse(req.body);
    const auth = getAuth(req);
    const ok = await deps.devices.setPushToken(auth.deviceDbId, token);
    if (!ok) throw notFound('Device not found');
    res.status(204).end();
  });

  // Phase 13: THIS device publishes a new signed prekey (docs/PROTOCOL.md section 26.2).
  router.put('/me/prekey', async (req, res) => {
    const auth = getAuth(req);
    res.json(await rotateSignedPrekey(deps, auth.deviceDbId, req.body));
  });

  // Logs out ONE device (also works for the current one). Only the owner's own devices are reachable.
  router.delete('/:id', async (req, res) => {
    const { id } = deviceIdParamSchema.parse(req.params);
    const auth = getAuth(req);
    const device = await deps.devices.findActiveById(id);
    if (!device || device.userId !== auth.userId) throw notFound('Device not found');
    await logoutDevice(deps, auth.userId, device.id);
    res.status(204).end();
  });

  return router;
}
