import { beforeEach, describe, expect, it } from 'vitest';
import { LIMITS } from '@pookie/shared';
import { attachDevice } from './services/devices';
import { authenticateAccessToken } from './services/authn';
import { issueSession, refreshSession, revokeAllSessions, revokeDeviceSession } from './services/session';
import { makeDevice, makeDeviceWithBadSignature, makeDeps } from './tests/helpers';

const code = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
};

let h: ReturnType<typeof makeDeps>;
beforeEach(() => {
  h = makeDeps();
});

async function loggedInDevice(userId = 'u1') {
  const device = await attachDevice(h.deps, userId, await makeDevice());
  const tokens = await issueSession(h.deps, userId, device.id);
  return { device, tokens };
}

describe('refresh token rotation', () => {
  it('replaces the refresh token on every use and keeps the same family', async () => {
    const { tokens } = await loggedInDevice();
    const r1 = await refreshSession(h.deps, tokens.refreshToken);
    expect(r1.tokens.refreshToken).not.toBe(tokens.refreshToken);
    const r2 = await refreshSession(h.deps, r1.tokens.refreshToken);
    const families = new Set([...h.refresh.tokens.values()].map((t) => t.family));
    expect(families.size).toBe(1);
    expect(r2.tokens.accessToken).toBeTruthy();
  });

  it('the new access token works', async () => {
    const { tokens } = await loggedInDevice();
    const r = await refreshSession(h.deps, tokens.refreshToken);
    const ctx = await authenticateAccessToken(h.deps, r.tokens.accessToken);
    expect(ctx.userId).toBe('u1');
  });

  it('rejects unknown tokens', async () => {
    expect(await code(refreshSession(h.deps, 'x'.repeat(43)))).toBe('unauthorized');
  });

  it('rejects expired tokens without treating them as theft', async () => {
    const { tokens, device } = await loggedInDevice();
    h.clock.advanceMs(31 * 24 * 60 * 60 * 1000);
    expect(await code(refreshSession(h.deps, tokens.refreshToken))).toBe('unauthorized');
    expect(await h.devices.findActiveById(device.id)).not.toBeNull();
  });
});

describe('reuse detection', () => {
  it('replaying an already-used refresh token revokes the whole family and the device', async () => {
    const { tokens, device } = await loggedInDevice();
    const r1 = await refreshSession(h.deps, tokens.refreshToken);

    // attacker (or a replayed request) presents the OLD token again
    expect(await code(refreshSession(h.deps, tokens.refreshToken))).toBe('session_revoked');

    // the newest token of that family is dead too
    expect(await code(refreshSession(h.deps, r1.tokens.refreshToken))).toBe('session_revoked');
    // and the device session is gone, so its access token stops working immediately
    expect(await h.devices.findActiveById(device.id)).toBeNull();
    expect(await code(authenticateAccessToken(h.deps, r1.tokens.accessToken))).toBe('session_revoked');
    expect(h.revoked.some((e) => e.deviceDbId === device.id)).toBe(true);
  });

  it('does not touch other devices of the same user', async () => {
    const a = await loggedInDevice();
    const b = await loggedInDevice();
    const r = await refreshSession(h.deps, a.tokens.refreshToken);
    expect(r.userId).toBe('u1');
    await code(refreshSession(h.deps, a.tokens.refreshToken)); // replay on device A
    expect(await h.devices.findActiveById(b.device.id)).not.toBeNull();
    expect((await refreshSession(h.deps, b.tokens.refreshToken)).userId).toBe('u1');
  });

  it('two concurrent refreshes with the same token never produce two live sessions', async () => {
    const { tokens } = await loggedInDevice();
    const results = await Promise.allSettled([
      refreshSession(h.deps, tokens.refreshToken),
      refreshSession(h.deps, tokens.refreshToken),
    ]);
    // The token can be consumed only once (atomic). The loser is treated as a replay, which may also
    // end the winner's session: that is the intended fail-safe, so "at most one" is the guarantee.
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeLessThanOrEqual(1);
    const live = [...h.refresh.tokens.values()].filter((t) => !t.usedAt && !t.revokedAt);
    expect(live.length).toBeLessThanOrEqual(1);
  });
});

describe('logout', () => {
  it('logging out one device takes effect immediately and only for that device', async () => {
    const a = await loggedInDevice();
    const b = await loggedInDevice();
    await revokeDeviceSession(h.deps, 'u1', a.device.id);

    // the 15-minute access token of A is still cryptographically valid, but rejected right now
    expect(await code(authenticateAccessToken(h.deps, a.tokens.accessToken))).toBe('session_revoked');
    expect(await code(refreshSession(h.deps, a.tokens.refreshToken))).toBe('session_revoked');
    expect((await authenticateAccessToken(h.deps, b.tokens.accessToken)).deviceDbId).toBe(b.device.id);
  });

  it('logout-all invalidates every device and every refresh token', async () => {
    const a = await loggedInDevice();
    const b = await loggedInDevice();
    await revokeAllSessions(h.deps, 'u1');
    // one session:revoked event per device, captured BEFORE the replays below add more
    expect(h.revoked.map((e) => e.deviceDbId).sort()).toEqual([a.device.id, b.device.id].sort());
    for (const d of [a, b]) {
      expect(await code(authenticateAccessToken(h.deps, d.tokens.accessToken))).toBe('session_revoked');
      expect(await code(refreshSession(h.deps, d.tokens.refreshToken))).toBe('session_revoked');
    }
  });

  it('logout-all does not affect other users', async () => {
    await loggedInDevice('u1');
    const other = await loggedInDevice('u2');
    await revokeAllSessions(h.deps, 'u1');
    expect((await authenticateAccessToken(h.deps, other.tokens.accessToken)).userId).toBe('u2');
  });

  it("a token of user A cannot be used with user B's device", async () => {
    const a = await loggedInDevice('u1');
    const b = await loggedInDevice('u2');
    const forged = h.deps.tokens.signAccessToken('u1', b.device.id);
    expect(await code(authenticateAccessToken(h.deps, forged))).toBe('session_revoked');
    expect(a.device.userId).toBe('u1');
  });
});

describe('devices', () => {
  it(`allows at most ${LIMITS.maxDevicesPerUser} active devices`, async () => {
    for (let i = 0; i < LIMITS.maxDevicesPerUser; i++) await attachDevice(h.deps, 'u1', await makeDevice(`d${i}`));
    expect(await code(attachDevice(h.deps, 'u1', await makeDevice('one-too-many')))).toBe('device_limit');
    // other users are not affected
    await expect(attachDevice(h.deps, 'u2', await makeDevice())).resolves.toBeDefined();
  });

  it('frees a slot when a device is logged out', async () => {
    const first = await attachDevice(h.deps, 'u1', await makeDevice('d0'));
    for (let i = 1; i < LIMITS.maxDevicesPerUser; i++) await attachDevice(h.deps, 'u1', await makeDevice(`d${i}`));
    await revokeDeviceSession(h.deps, 'u1', first.id);
    await expect(attachDevice(h.deps, 'u1', await makeDevice('new'))).resolves.toBeDefined();
  });

  it('rejects a device whose identity key is not signed by its signing key', async () => {
    expect(await code(attachDevice(h.deps, 'u1', await makeDeviceWithBadSignature()))).toBe('invalid_device_keys');
    expect(await h.devices.countActive('u1')).toBe(0);
  });

  it('rejects garbage signatures without throwing', async () => {
    const d = await makeDevice();
    const bad = { ...d, identityKeySignature: Buffer.alloc(64, 9).toString('base64') };
    expect(await code(attachDevice(h.deps, 'u1', bad))).toBe('invalid_device_keys');
  });

  it("refuses a device uuid that belongs to another user", async () => {
    const d = await makeDevice();
    await attachDevice(h.deps, 'u1', d);
    expect(await code(attachDevice(h.deps, 'u2', d))).toBe('device_id_conflict');
  });

  it('logging in again on the same device reuses the row and kills its old refresh tokens', async () => {
    const d = await makeDevice();
    const first = await attachDevice(h.deps, 'u1', d);
    const oldTokens = await issueSession(h.deps, 'u1', first.id);
    const again = await attachDevice(h.deps, 'u1', d);
    expect(again.id).toBe(first.id);
    expect(await h.devices.countActive('u1')).toBe(1);
    expect(await code(refreshSession(h.deps, oldTokens.refreshToken))).toBe('session_revoked');
  });
});
