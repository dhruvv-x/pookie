import { createHash } from 'node:crypto';
import { Router } from 'express';
import type { Request } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { googleLoginSchema, loginSchema, refreshSchema, registerSchema } from '@pookie/shared';
import { requireAuth, getAuth } from '../middleware/auth';
import { makeLimiter } from '../middleware/rateLimit';
import {
  getMe,
  loginWithGoogle,
  loginWithPassword,
  logoutAll,
  logoutDevice,
  refreshTokens,
  registerWithPassword,
} from '../services/auth';
import type { AuthDeps } from '../services/auth';

const FIFTEEN_MIN = 15 * 60_000;

/** Rate-limit key per email (hashed, so Redis never stores addresses); falls back to the IP. */
function emailKey(req: Request): string {
  const body: unknown = req.body;
  if (typeof body === 'object' && body !== null) {
    const email = (body as { email?: unknown }).email;
    if (typeof email === 'string' && email.length > 0) {
      return `e:${createHash('sha256').update(email.trim().toLowerCase()).digest('hex')}`;
    }
  }
  return `ip:${ipKeyGenerator(req.ip ?? '')}`;
}

export function createAuthRouter(deps: AuthDeps): Router {
  const router = Router();
  const authn = requireAuth(deps);

  // Per-IP AND per-email limits on everything that checks credentials.
  const ipLimit = makeLimiter('auth-ip', FIFTEEN_MIN, 30);
  const emailLimit = makeLimiter('auth-email', FIFTEEN_MIN, 10, emailKey);
  const refreshLimit = makeLimiter('auth-refresh', FIFTEEN_MIN, 60);

  router.post('/register', ipLimit, emailLimit, async (req, res) => {
    const input = registerSchema.parse(req.body);
    res.status(201).json(await registerWithPassword(deps, input));
  });

  router.post('/login', ipLimit, emailLimit, async (req, res) => {
    const input = loginSchema.parse(req.body);
    res.json(await loginWithPassword(deps, input));
  });

  router.post('/google', ipLimit, async (req, res) => {
    const input = googleLoginSchema.parse(req.body);
    res.json(await loginWithGoogle(deps, input));
  });

  router.post('/refresh', refreshLimit, async (req, res) => {
    const { refreshToken } = refreshSchema.parse(req.body);
    const result = await refreshTokens(deps, refreshToken);
    res.json({ tokens: result.tokens });
  });

  router.post('/logout', authn, async (req, res) => {
    const auth = getAuth(req);
    await logoutDevice(deps, auth.userId, auth.deviceDbId);
    res.status(204).end();
  });

  router.post('/logout-all', authn, async (req, res) => {
    await logoutAll(deps, getAuth(req).userId);
    res.status(204).end();
  });

  router.get('/me', authn, async (req, res) => {
    const auth = getAuth(req);
    res.json({ user: await getMe(deps, auth.userId), deviceId: auth.deviceDbId });
  });

  return router;
}
