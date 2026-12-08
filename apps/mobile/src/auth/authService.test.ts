import { registerDeviceSchema } from '@pookie/shared';
import type { AuthResponse } from '@pookie/shared';
import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../api/client';
import { ApiError } from '../api/errors';
import type { HttpFn, HttpRequest } from '../api/http';
import { createMemoryStore } from '../lib/kvStore';
import { makeFakeSodium, makeTokens, makeUser } from '../testing/helpers';
import { AuthService } from './authService';
import { DEVICE_KEY, DeviceIdentityStore } from './deviceIdentityStore';
import { PREKEY_KEY } from './prekeys';
import { SESSION_KEY, SessionManager } from './session';

function authResponse(n: number): AuthResponse {
  return { user: makeUser(), device: { id: 'b'.repeat(24), deviceId: 'whatever' }, tokens: makeTokens(n) };
}

function setup(handler: (req: HttpRequest, calls: HttpRequest[]) => unknown) {
  const store = createMemoryStore();
  const calls: HttpRequest[] = [];
  const http = vi.fn(async (req: HttpRequest) => {
    calls.push(req);
    return handler(req, calls);
  }) as unknown as HttpFn & ReturnType<typeof vi.fn>;
  const session = new SessionManager({
    store,
    refreshRequest: async (rt) => (await http<{ tokens: ReturnType<typeof makeTokens> }>({ method: 'POST', path: '/api/auth/refresh', body: { refreshToken: rt } })).tokens,
  });
  const identity = new DeviceIdentityStore(store, async () => makeFakeSodium());
  const auth = new AuthService({
    http,
    api: new ApiClient(http, session),
    session,
    identity,
    deviceInfo: () => ({ name: 'Pixel 8', platform: 'android' }),
  });
  const signedOut = vi.fn();
  auth.onSignedOut(signedOut);
  return { auth, store, calls, signedOut, http };
}

describe('AuthService login / register', () => {
  it('login: creates device keys, sends only PUBLIC material, stores the session', async () => {
    const { auth, store, calls } = setup(() => authResponse(1));
    await auth.login({ email: 'a@example.com', password: 'secret-pass' });

    const body = calls[0]?.body as { device: unknown };
    expect(registerDeviceSchema.safeParse(body.device).success).toBe(true);

    const identity = JSON.parse((await store.get(DEVICE_KEY)) ?? '{}') as { identitySecretKey: string; signingSecretKey: string };
    const sent = JSON.stringify(calls[0]?.body);
    expect(sent.includes(identity.identitySecretKey)).toBe(false);
    expect(sent.includes(identity.signingSecretKey)).toBe(false);

    // Phase 13b: the registration carries the PUBLIC signed prekey (id 1), never its private half
    const device = (body as { device: { signedPrekey?: { id: number } } }).device;
    expect(device.signedPrekey?.id).toBe(1);
    const prekeys = JSON.parse((await store.get(PREKEY_KEY)) ?? '{}') as { current: { secretKey: string } };
    expect(sent.includes(prekeys.current.secretKey)).toBe(false);

    const saved = JSON.parse((await store.get(SESSION_KEY)) ?? '{}') as { refreshToken: string; serverDeviceId: string };
    expect(saved.refreshToken).toBe(makeTokens(1).refreshToken);
    expect(saved.serverDeviceId).toBe('b'.repeat(24));
  });

  it('keeps the same device uuid for a second login on the same phone', async () => {
    const { auth, calls } = setup(() => authResponse(1));
    await auth.login({ email: 'a@example.com', password: 'x' });
    await auth.login({ email: 'a@example.com', password: 'x' });
    const ids = calls.map((c) => (c.body as { device: { deviceId: string } }).device.deviceId);
    expect(ids[0]).toBe(ids[1]);
  });

  it('device_id_conflict: fresh uuid + keys, retried exactly once', async () => {
    const { auth, calls, store } = setup((_req, all) => {
      if (all.length === 1) throw new ApiError(409, 'device_id_conflict', 'taken');
      return authResponse(1);
    });
    await auth.register({ email: 'a@example.com', password: 'secret-pass', displayName: 'Aman' });
    expect(calls).toHaveLength(2);
    const first = (calls[0]?.body as { device: { deviceId: string; identityKey: string } }).device;
    const second = (calls[1]?.body as { device: { deviceId: string; identityKey: string } }).device;
    expect(first.deviceId === second.deviceId).toBe(false);
    expect(first.identityKey === second.identityKey).toBe(false);
    const stored = JSON.parse((await store.get(DEVICE_KEY)) ?? '{}') as { deviceId: string };
    expect(stored.deviceId).toBe(second.deviceId);
  });

  it('a second device_id_conflict is NOT retried again', async () => {
    const { auth, calls } = setup(() => {
      throw new ApiError(409, 'device_id_conflict', 'taken');
    });
    await expect(auth.login({ email: 'a@example.com', password: 'x' })).rejects.toMatchObject({ code: 'device_id_conflict' });
    expect(calls).toHaveLength(2);
  });

  it('other errors (wrong password) pass through and leave no session', async () => {
    const { auth, store } = setup(() => {
      throw new ApiError(401, 'invalid_credentials', 'nope');
    });
    await expect(auth.login({ email: 'a@example.com', password: 'bad' })).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(await store.get(SESSION_KEY)).toBeNull();
  });
});

describe('AuthService logout', () => {
  async function loggedIn(extra?: (req: HttpRequest) => unknown) {
    const ctx = setup((req) => {
      const special = extra?.(req);
      if (special !== undefined) return special;
      if (req.path === '/api/auth/login') return authResponse(1);
      return undefined; // 204
    });
    await ctx.auth.login({ email: 'a@example.com', password: 'x' });
    return ctx;
  }

  it('logout: server called, tokens AND device keys deleted, UI told', async () => {
    const { auth, store, calls, signedOut } = await loggedIn();
    const result = await auth.logout();
    expect(result.serverConfirmed).toBe(true);
    expect(calls.at(-1)?.path).toBe('/api/auth/logout');
    expect(await store.get(SESSION_KEY)).toBeNull();
    expect(await store.get(DEVICE_KEY)).toBeNull();
    expect(signedOut).toHaveBeenCalled();
  });

  it('logout while offline: still wipes the phone, but says the server was not confirmed', async () => {
    const { auth, store } = await loggedIn((req) => {
      if (req.path === '/api/auth/logout') throw new ApiError(0, 'network', 'offline');
      return undefined;
    });
    const result = await auth.logout();
    expect(result.serverConfirmed).toBe(false);
    expect(await store.get(SESSION_KEY)).toBeNull();
    expect(await store.get(DEVICE_KEY)).toBeNull();
  });

  it('logoutAll uses its own endpoint and wipes the phone', async () => {
    const { auth, store, calls } = await loggedIn();
    await auth.logoutAll();
    expect(calls.at(-1)?.path).toBe('/api/auth/logout-all');
    expect(await store.get(SESSION_KEY)).toBeNull();
    expect(await store.get(DEVICE_KEY)).toBeNull();
  });

  it('session_revoked on any call: phone wiped (tokens + keys) and UI told, no refresh attempted', async () => {
    const { auth, store, signedOut, calls } = await loggedIn((req) => {
      if (req.path === '/api/devices') throw new ApiError(401, 'session_revoked', 'revoked');
      return undefined;
    });
    await expect(auth.listDevices()).rejects.toMatchObject({ name: 'SessionEndedError' });
    await new Promise((r) => setTimeout(r, 0));
    expect(await store.get(SESSION_KEY)).toBeNull();
    expect(await store.get(DEVICE_KEY)).toBeNull();
    expect(signedOut).toHaveBeenCalled();
    expect(calls.some((c) => c.path === '/api/auth/refresh')).toBe(false);
  });
});
