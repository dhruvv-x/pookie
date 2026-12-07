import { describe, expect, it, vi } from 'vitest';
import { createMemoryStore } from '../lib/kvStore';
import { SESSION_KEY, SessionManager } from '../auth/session';
import { makeSession, makeTokens, tick } from '../testing/helpers';
import { ApiClient } from './client';
import { ApiError, SessionEndedError } from './errors';
import type { HttpFn, HttpRequest } from './http';

async function setup(handler: (req: HttpRequest) => unknown, sessionOver = {}) {
  const store = createMemoryStore();
  await store.set(SESSION_KEY, JSON.stringify(makeSession(1, sessionOver)));
  const refreshRequest = vi.fn(async () => {
    await tick();
    return makeTokens(2);
  });
  const session = new SessionManager({ store, refreshRequest });
  const http = vi.fn(async (req: HttpRequest) => {
    await tick();
    return handler(req);
  }) as unknown as HttpFn & ReturnType<typeof vi.fn>;
  return { api: new ApiClient(http, session), session, store, refreshRequest, http };
}

describe('ApiClient', () => {
  it('3 parallel calls that all hit token_expired share ONE refresh and all succeed', async () => {
    const { api, refreshRequest } = await setup((req) => {
      if (req.token === 'access-1') throw new ApiError(401, 'token_expired', 'expired');
      return { ok: req.path };
    });
    const results = await Promise.all([api.request('GET', '/a'), api.request('GET', '/b'), api.request('GET', '/c')]);
    expect(results).toEqual([{ ok: '/a' }, { ok: '/b' }, { ok: '/c' }]);
    expect(refreshRequest).toHaveBeenCalledTimes(1);
  });

  it('session_revoked: no refresh attempt, everything cleared, SessionEndedError', async () => {
    const { api, store, refreshRequest } = await setup(() => {
      throw new ApiError(401, 'session_revoked', 'revoked');
    });
    await expect(api.request('GET', '/x')).rejects.toBeInstanceOf(SessionEndedError);
    expect(refreshRequest).toHaveBeenCalledTimes(0);
    expect(await store.get(SESSION_KEY)).toBeNull();
  });

  it('refreshes proactively when the local expiry has passed (no wasted 401)', async () => {
    const { api, http, refreshRequest } = await setup((req) => ({ token: req.token }), { accessExpiresAt: Date.now() - 1 });
    expect(await api.request('GET', '/x')).toEqual({ token: 'access-2' });
    expect(refreshRequest).toHaveBeenCalledTimes(1);
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('retries only once: token_expired twice in a row ends the session', async () => {
    const { api, refreshRequest } = await setup(() => {
      throw new ApiError(401, 'token_expired', 'expired');
    });
    await expect(api.request('GET', '/x')).rejects.toBeInstanceOf(SessionEndedError);
    expect(refreshRequest).toHaveBeenCalledTimes(1);
  });

  it('passes other errors through untouched and keeps the session', async () => {
    const { api, store } = await setup(() => {
      throw new ApiError(404, 'not_found', 'nope');
    });
    await expect(api.request('GET', '/x')).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(await store.get(SESSION_KEY)).not.toBeNull();
  });

  it('sends the body and the Bearer token', async () => {
    const { api, http } = await setup(() => ({}));
    await api.request('POST', '/y', { a: 1 });
    expect(http).toHaveBeenCalledWith({ method: 'POST', path: '/y', token: 'access-1', body: { a: 1 } });
  });
});
