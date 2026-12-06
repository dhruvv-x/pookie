import { Router } from 'express';
import { deviceIdParamSchema } from '@pookie/shared';
import type { DeviceInfo } from '@pookie/shared';
import { getAuth, requireAuth } from '../middleware/auth';
import { logoutDevice } from '../services/auth';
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
