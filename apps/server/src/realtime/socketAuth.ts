import { authenticateAccessToken } from '../services/authn';
import type { AuthContext, AuthnDeps } from '../services/authn';
import { AppError } from '../utils/errors';

/** Minimal shape of a Socket.IO socket, so this file compiles before socket.io is installed (Phase 3). */
export interface HandshakeSocketLike {
  handshake: { auth: Record<string, unknown> };
  data: Record<string, unknown>;
}

/**
 * `io.use(makeSocketAuth(deps))`. The client connects with `io(url, { auth: { token: accessToken } })`.
 * Same checks as HTTP: valid JWT AND device not revoked.
 * A rejected handshake surfaces on the client as `connect_error` whose `message` is the error CODE
 * (`token_expired`, `session_revoked`, `invalid_token`, `unauthorized`), so the app can refresh or log out.
 */
export function makeSocketAuth(deps: AuthnDeps) {
  return (socket: HandshakeSocketLike, next: (err?: Error) => void): void => {
    const token = socket.handshake.auth['token'];
    if (typeof token !== 'string' || token.length === 0) {
      next(new Error('unauthorized'));
      return;
    }
    authenticateAccessToken(deps, token)
      .then((ctx: AuthContext) => {
        socket.data['auth'] = ctx;
        next();
      })
      .catch((err: unknown) => next(new Error(err instanceof AppError ? err.code : 'unauthorized')));
  };
}
