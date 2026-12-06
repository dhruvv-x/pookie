import { beforeEach, describe, expect, it } from 'vitest';
import {
  getMe,
  invalidCredentials,
  loginWithGoogle,
  loginWithPassword,
  logoutAll,
  logoutDevice,
  refreshTokens,
  registerWithPassword,
} from './services/auth';
import { authenticateAccessToken } from './services/authn';
import { fakeGoogle, makeDevice, makeDeviceWithBadSignature, makeDeps } from './tests/helpers';

const code = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
};

const google = fakeGoogle({
  'g-victim': { sub: 'sub-victim', email: 'victim@example.com', emailVerified: true, name: 'Vic Tim' },
  'g-new': { sub: 'sub-new', email: 'new@example.com', emailVerified: true, name: 'New Person' },
  'g-unverified': { sub: 'sub-unv', email: 'victim@example.com', emailVerified: false },
});

let h: ReturnType<typeof makeDeps>;
beforeEach(() => {
  h = makeDeps({ google });
});

const reg = async (email = 'a@example.com', password = 'password-1234') =>
  registerWithPassword(h.deps, { email, password, displayName: 'Dhruv', device: await makeDevice() });

describe('register + login', () => {
  it('registers, stores only a bcrypt hash, and returns working tokens', async () => {
    const res = await reg();
    expect(res.user.email).toBe('a@example.com');
    expect(res.user.hasPassword).toBe(true);
    const stored = await h.users.findByEmail('a@example.com');
    expect(stored?.passwordHash).toMatch(/^\$2[ab]\$04\$/);
    expect(JSON.stringify(res)).not.toContain(stored?.passwordHash ?? 'x');
    const ctx = await authenticateAccessToken(h.deps, res.tokens.accessToken);
    expect(ctx.userId).toBe(res.user.id);
    expect(ctx.deviceDbId).toBe(res.device.id);
  });

  it('refuses a duplicate email', async () => {
    await reg();
    expect(await code(reg())).toBe('email_taken');
  });

  it('refuses registration with a forged device signature and creates no account', async () => {
    const input = { email: 'b@example.com', password: 'password-1234', displayName: 'B', device: await makeDeviceWithBadSignature() };
    expect(await code(registerWithPassword(h.deps, input))).toBe('invalid_device_keys');
    expect(await h.users.findByEmail('b@example.com')).toBeNull();
  });

  it('logs in with the right password on a new device', async () => {
    await reg();
    const res = await loginWithPassword(h.deps, { email: 'a@example.com', password: 'password-1234', device: await makeDevice('Second') });
    expect(res.tokens.refreshToken).toBeTruthy();
    expect(await h.devices.countActive(res.user.id)).toBe(2);
  });

  it('gives the IDENTICAL error for unknown email, wrong password and Google-only accounts', async () => {
    await reg();
    await loginWithGoogle(h.deps, { idToken: 'g-new', device: await makeDevice() });
    const attempts = [
      { email: 'a@example.com', password: 'wrong-password' },
      { email: 'nobody@example.com', password: 'password-1234' },
      { email: 'new@example.com', password: 'password-1234' },
    ];
    const errors = [];
    for (const a of attempts) {
      try {
        await loginWithPassword(h.deps, { ...a, device: await makeDevice() });
      } catch (e) {
        errors.push(e);
      }
    }
    expect(errors).toHaveLength(3);
    const expected = invalidCredentials();
    for (const e of errors) {
      expect((e as { status: number }).status).toBe(401);
      expect((e as Error).message).toBe(expected.message);
      expect((e as { code: string }).code).toBe('invalid_credentials');
    }
  });

  it('enforces the 5 device limit on login (after credentials are verified)', async () => {
    await reg();
    for (let i = 0; i < 4; i++) {
      await loginWithPassword(h.deps, { email: 'a@example.com', password: 'password-1234', device: await makeDevice(`d${i}`) });
    }
    expect(
      await code(loginWithPassword(h.deps, { email: 'a@example.com', password: 'password-1234', device: await makeDevice('6th') })),
    ).toBe('device_limit');
    // wrong password on a full account still says invalid_credentials, not device_limit
    expect(
      await code(loginWithPassword(h.deps, { email: 'a@example.com', password: 'nope-nope-nope', device: await makeDevice('7th') })),
    ).toBe('invalid_credentials');
  });
});

describe('refresh / logout through the auth service', () => {
  it('refresh rotates, logout kills the device immediately, logout-all kills the rest', async () => {
    const a = await reg();
    const b = await loginWithPassword(h.deps, { email: 'a@example.com', password: 'password-1234', device: await makeDevice('B') });

    const rotated = await refreshTokens(h.deps, a.tokens.refreshToken);
    expect(rotated.tokens.refreshToken).not.toBe(a.tokens.refreshToken);

    await logoutDevice(h.deps, a.user.id, a.device.id);
    expect(await code(authenticateAccessToken(h.deps, rotated.tokens.accessToken))).toBe('session_revoked');
    expect((await authenticateAccessToken(h.deps, b.tokens.accessToken)).userId).toBe(a.user.id);

    await logoutAll(h.deps, a.user.id);
    expect(await code(authenticateAccessToken(h.deps, b.tokens.accessToken))).toBe('session_revoked');
    expect(await code(refreshTokens(h.deps, b.tokens.refreshToken))).toBe('session_revoked');
  });

  it('getMe returns the public profile without secrets', async () => {
    const a = await reg();
    const me = await getMe(h.deps, a.user.id);
    expect(me).toEqual({ id: a.user.id, email: 'a@example.com', displayName: 'Dhruv', about: '', hasPassword: true, hasGoogle: false });
  });
});

describe('Google login', () => {
  it('creates a Google-only account for a new verified email', async () => {
    const res = await loginWithGoogle(h.deps, { idToken: 'g-new', device: await makeDevice() });
    expect(res.user).toMatchObject({ email: 'new@example.com', displayName: 'New Person', hasPassword: false, hasGoogle: true });
    expect(res.passwordAccountMerged).toBeUndefined();
  });

  it('is repeatable: the same Google account logs into the same user', async () => {
    const first = await loginWithGoogle(h.deps, { idToken: 'g-new', device: await makeDevice() });
    const second = await loginWithGoogle(h.deps, { idToken: 'g-new', device: await makeDevice() });
    expect(second.user.id).toBe(first.user.id);
  });

  it('rejects invalid tokens and unverified emails', async () => {
    expect(await code(loginWithGoogle(h.deps, { idToken: 'garbage', device: await makeDevice() }))).toBe('unauthorized');
    expect(await code(loginWithGoogle(h.deps, { idToken: 'g-unverified', device: await makeDevice() }))).toBe('unauthorized');
    expect(h.users.users.size).toBe(0);
  });

  it('answers 503 when Google is not configured', async () => {
    const plain = makeDeps();
    expect(await code(loginWithGoogle(plain.deps, { idToken: 'g-new', device: await makeDevice() }))).toBe('google_not_configured');
  });

  it('rejects a bad device signature before doing anything', async () => {
    expect(await code(loginWithGoogle(h.deps, { idToken: 'g-new', device: await makeDeviceWithBadSignature() }))).toBe('invalid_device_keys');
    expect(h.users.users.size).toBe(0);
  });

  it('GOOGLE WINS: takes over a password account, removes the password and ends the attacker sessions', async () => {
    // attacker pre-registers the victim's email with a password they know, and has a live session
    const attacker = await registerWithPassword(h.deps, {
      email: 'victim@example.com',
      password: 'attacker-knows-this',
      displayName: 'Totally Vic',
      device: await makeDevice('Attacker phone'),
    });
    expect((await h.users.findByEmail('victim@example.com'))?.passwordHash).toBeTruthy();

    // the real owner later signs in with Google
    const owner = await loginWithGoogle(h.deps, { idToken: 'g-victim', device: await makeDevice('Owner phone') });

    expect(owner.user.id).toBe(attacker.user.id); // same account, now owned via Google
    expect(owner.passwordAccountMerged).toBe(true);
    expect(owner.user.hasPassword).toBe(false);
    expect(owner.user.hasGoogle).toBe(true);
    const stored = await h.users.findByEmail('victim@example.com');
    expect(stored?.passwordHash).toBeUndefined();
    expect(stored?.googleSub).toBe('sub-victim');

    // the attacker's password no longer works...
    expect(
      await code(loginWithPassword(h.deps, { email: 'victim@example.com', password: 'attacker-knows-this', device: await makeDevice() })),
    ).toBe('invalid_credentials');
    // ...and their existing session is dead right now
    expect(await code(authenticateAccessToken(h.deps, attacker.tokens.accessToken))).toBe('session_revoked');
    expect(await code(refreshTokens(h.deps, attacker.tokens.refreshToken))).toBe('session_revoked');
    // while the owner's new session works
    expect((await authenticateAccessToken(h.deps, owner.tokens.accessToken)).userId).toBe(owner.user.id);
    // attacker device is revoked, only the owner's device is active
    expect(await h.devices.countActive(owner.user.id)).toBe(1);
  });

  it('does not end sessions when no password account was taken over', async () => {
    const first = await loginWithGoogle(h.deps, { idToken: 'g-new', device: await makeDevice('A') });
    await loginWithGoogle(h.deps, { idToken: 'g-new', device: await makeDevice('B') });
    expect((await authenticateAccessToken(h.deps, first.tokens.accessToken)).userId).toBe(first.user.id);
  });
});
