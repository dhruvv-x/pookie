import { authenticateAccessToken } from '../services/authn';
import type { AuthContext, AuthnDeps } from '../services/authn';
import { unauthorized } from '../utils/errors';

/** Minimal shape of a Socket.IO socket, so this file compiles before socket.io is installed (Phase 3). */
export interface HandshakeSocketLike {
  handshake: { auth: Record<string, unknown> };
  data: Record<string, unknown>;
}

/**
 * STUB for Phase 3: `io.use(makeSocketAuth(deps))`.
 * The client connects with `io(url, { auth: { token: accessToken } })`.
 * Same checks as HTTP: valid JWT AND device not revoked.
 */
export function makeSocketAuth(deps: AuthnDeps) {
  return (socket: HandshakeSocketLike, next: (err?: Error) => void): void => {
    const token = socket.handshake.auth['token'];
    if (typeof token !== 'string' || token.length === 0) {
      next(unauthorized('Missing token'));
      return;
    }
    authenticateAccessToken(deps, token)
      .then((ctx: AuthContext) => {
        socket.data['auth'] = ctx;
        next();
      })
      .catch((err: unknown) => next(err instanceof Error ? err : unauthorized()));
  };
}
