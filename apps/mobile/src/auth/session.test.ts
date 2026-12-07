import { describe, expect, it, vi } from 'vitest';
import { ApiError, SessionEndedError } from '../api/errors';
import type { KeyValueStore } from '../lib/kvStore';
import { createMemoryStore } from '../lib/kvStore';
import { makeSession, makeTokens, tick } from '../testing/helpers';
import type { StoredSession } from './session';
import { SESSION_KEY, SessionManager } from './session';

async function setup(session: StoredSession | null = makeSession(1), refresh?: (rt: string) => Promise<ReturnType<typeof makeTokens>>) {
  const store = createMemoryStore();
  if (session) await store.set(SESSION_KEY, JSON.stringify(session));
  const refreshRequest = vi.fn(refresh ?? (async () => makeTokens(2)));
  const manager = new SessionManager({ store, refreshRequest });
  return { store, manager, refreshRequest };
}

describe('SessionManager.refresh', () => {
  it('is single-flight: 5 concurrent refreshes make ONE request', async () => {
    const { manager, refreshRequest } = await setup(makeSession(1), async () => {
      await tick();
      return makeTokens(2);
    });
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => manager.refresh()));
    expect(refreshRequest).toHaveBeenCalledTimes(1);
    for (const r of results) expect(r.refreshToken).toBe(makeTokens(2).refreshToken);
  });

  it('writes the new refresh token to the store BEFORE returning it', async () => {
    const { store, manager } = await setup();
    const next = await manager.refresh();
    const saved = JSON.parse((await store.get(SESSION_KEY)) ?? '{}') as StoredSession;
    expect(saved.refreshToken).toBe(next.refreshToken);
    expect(saved.refreshToken === makeSession(1).refreshToken).toBe(false);
  });

  it('does not rotate again when the caller only holds a stale access token', async () => {
    const { manager, refreshRequest } = await setup(makeSession(2));
    const s = await manager.refresh('access-1'); // caller got a 401 with access-1, session already has access-2
    expect(s.accessToken).toBe('access-2');
    expect(refreshRequest).toHaveBeenCalledTimes(0);
  });

  it('a definitive 401 ends the session once: store cleared, listener called, SessionEndedError', async () => {
    const { store, manager } = await setup(makeSession(1), async () => {
      throw new ApiError(401, 'invalid_token', 'x');
    });
    const ended = vi.fn();
    manager.onEnded(ended);
    await expect(manager.refresh()).rejects.toBeInstanceOf(SessionEndedError);
    expect(await store.get(SESSION_KEY)).toBeNull();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('a network error keeps the session (the old token is NOT retried blindly)', async () => {
    let fail = true;
    const { store, manager, refreshRequest } = await setup(makeSession(1), async () => {
      if (fail) throw new ApiError(0, 'network', 'offline');
      return makeTokens(2);
    });
    const ended = vi.fn();
    manager.onEnded(ended);
    await expect(manager.refresh()).rejects.toMatchObject({ code: 'network' });
    expect(ended).toHaveBeenCalledTimes(0);
    expect(await store.get(SESSION_KEY)).not.toBeNull();
    fail = false;
    const s = await manager.refresh(); // in-flight state was cleared, a later attempt works
    expect(s.accessToken).toBe('access-2');
    expect(refreshRequest).toHaveBeenCalledTimes(2);
  });

  it('ends the session when the new token cannot be saved (old token is useless after rotation)', async () => {
    const memory = createMemoryStore();
    await memory.set(SESSION_KEY, JSON.stringify(makeSession(1)));
    const store: KeyValueStore = {
      get: (k) => memory.get(k),
      set: async () => {
        throw new Error('keystore broken');
      },
      delete: (k) => memory.delete(k),
    };
    const manager = new SessionManager({ store, refreshRequest: async () => makeTokens(2) });
    await expect(manager.refresh()).rejects.toBeInstanceOf(SessionEndedError);
    expect(await memory.get(SESSION_KEY)).toBeNull();
  });

  it('throws SessionEndedError when there is no session', async () => {
    const { manager } = await setup(null);
    await expect(manager.refresh()).rejects.toBeInstanceOf(SessionEndedError);
  });
});

describe('SessionManager.getFreshAccessToken', () => {
  it('returns the stored token while it is valid', async () => {
    const { manager, refreshRequest } = await setup(makeSession(1));
    expect(await manager.getFreshAccessToken()).toBe('access-1');
    expect(refreshRequest).toHaveBeenCalledTimes(0);
  });

  it('refreshes first when the token is (almost) expired', async () => {
    const { manager, refreshRequest } = await setup(makeSession(1, { accessExpiresAt: Date.now() + 5_000 }));
    expect(await manager.getFreshAccessToken()).toBe('access-2');
    expect(refreshRequest).toHaveBeenCalledTimes(1);
  });

  it('throws SessionEndedError without a session', async () => {
    const { manager } = await setup(null);
    await expect(manager.getFreshAccessToken()).rejects.toBeInstanceOf(SessionEndedError);
  });

  it('ignores a damaged stored session', async () => {
    const store = createMemoryStore({ [SESSION_KEY]: '{"accessToken": 5}' });
    const manager = new SessionManager({ store, refreshRequest: async () => makeTokens(2) });
    expect(await manager.get()).toBeNull();
  });
});
