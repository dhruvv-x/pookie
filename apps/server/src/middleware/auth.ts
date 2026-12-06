import type { Request, RequestHandler } from 'express';
import { authenticateAccessToken } from '../services/authn';
import type { AuthContext, AuthnDeps } from '../services/authn';
import { unauthorized } from '../utils/errors';

const contexts = new WeakMap<Request, AuthContext>();

/** Returns the authenticated user/device of this request. Only valid behind `requireAuth`. */
export function getAuth(req: Request): AuthContext {
  const ctx = contexts.get(req);
  if (!ctx) throw unauthorized();
  return ctx;
}

/** Bearer token + device-not-revoked check on EVERY request. */
export function requireAuth(deps: AuthnDeps): RequestHandler {
  return async (req, _res, next) => {
    try {
      const header = req.headers.authorization;
      const match = typeof header === 'string' ? /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/.exec(header) : null;
      if (!match || !match[1]) throw unauthorized('Missing bearer token');
      contexts.set(req, await authenticateAccessToken(deps, match[1]));
      next();
    } catch (err) {
      next(err);
    }
  };
}
