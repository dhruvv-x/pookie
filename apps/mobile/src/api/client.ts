import type { SessionManager } from '../auth/session';
import { ApiError, SessionEndedError } from './errors';
import type { HttpFn } from './http';

/**
 * Authenticated API calls.
 *  - token_expired (401) -> one shared refresh, then ONE retry
 *  - any other 401 (session_revoked, invalid_token, unauthorized) -> the session is dead: clear everything
 *    and throw SessionEndedError. We never try to refresh after session_revoked.
 */
export class ApiClient {
  private readonly http: HttpFn;
  private readonly session: SessionManager;

  constructor(http: HttpFn, session: SessionManager) {
    this.http = http;
    this.session = session;
  }

  async request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
    let token = await this.session.getFreshAccessToken();
    for (let attempt = 0; ; attempt++) {
      try {
        const req: { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; token: string; body?: unknown } = {
          method,
          path,
          token,
        };
        if (body !== undefined) req.body = body;
        return await this.http<T>(req);
      } catch (err) {
        if (!(err instanceof ApiError) || err.status !== 401) throw err;
        if (err.code === 'token_expired' && attempt === 0) {
          token = (await this.session.refresh(token)).accessToken;
          continue;
        }
        await this.session.end();
        throw new SessionEndedError();
      }
    }
  }
}
