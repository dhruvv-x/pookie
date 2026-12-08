import { Router } from 'express';
import { getAuth, requireAuth } from '../middleware/auth';
import { makeLimiter } from '../middleware/rateLimit';
import type { AuthDeps } from '../services/auth';
import { cancelScheduled, listScheduled, replaceScheduled, scheduleMessage } from '../services/scheduled';
import type { ScheduledDeps } from '../services/scheduled';

/** Scheduled messages (docs/PROTOCOL.md section 24). Responses never contain ciphertext. */
export function createScheduledRouter(authDeps: AuthDeps, deps: ScheduledDeps): Router {
  const router = Router();
  router.use(requireAuth(authDeps));
  const mutateLimit = makeLimiter('scheduled-mutate', 60_000, 30, (req) => `u:${getAuth(req).userId}`);
  const readLimit = makeLimiter('scheduled-read', 60_000, 60, (req) => `u:${getAuth(req).userId}`);

  router.post('/', mutateLimit, async (req, res) => {
    const { item, created } = await scheduleMessage(deps, getAuth(req), req.body);
    res.status(created ? 201 : 200).json(item);
  });

  router.get('/', readLimit, async (req, res) => {
    res.json({ items: await listScheduled(deps, getAuth(req)) });
  });

  router.put('/:clientId', mutateLimit, async (req, res) => {
    res.json(await replaceScheduled(deps, getAuth(req), String(req.params.clientId), req.body));
  });

  router.delete('/:clientId', mutateLimit, async (req, res) => {
    res.json(await cancelScheduled(deps, getAuth(req), String(req.params.clientId)));
  });

  return router;
}
