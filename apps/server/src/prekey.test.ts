import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PREKEY } from '@pookie/shared';
import type { Notifier } from './realtime/notifier';
import { attachDevice, listPublicDevices, rotateSignedPrekey } from './services/devices';
import { sendDirect, syncMessages } from './services/messaging';
import { MemoryMessageStore } from './tests/memoryMessages';
import { MemoryDeviceStore, MemoryRefreshStore, MemoryUserStore } from './tests/memoryStores';
import { makeClock, makeDevice, makeDeviceWithPrekeys } from './tests/helpers';
import { AppError } from './utils/errors';

const HOUR = 3_600_000;

async function setup() {
  const clock = makeClock();
  const users = new MemoryUserStore();
  const devices = new MemoryDeviceStore();
  const refresh = new MemoryRefreshStore();
  const messages = new MemoryMessageStore();
  const notifier: Notifier = {
    newMessage() {},
    status() {},
    typing() {},
    groupChanged() {},
    sessionRevoked() {},
    scheduleChanged() {},
  };
  const alice = await users.create({ email: 'alice@example.com', displayName: 'Alice' });
  const bob = await users.create({ email: 'bob@example.com', displayName: 'Bob' });
  const dDeps = { devices, refresh, now: clock.now };
  const aliceKeys = await makeDeviceWithPrekeys('Alice1');
  const bobKeys = await makeDeviceWithPrekeys('Bob1');
  const aliceDev = await attachDevice(dDeps, alice.id, { ...aliceKeys.device, signedPrekey: aliceKeys.prekey(1) });
  const bobDev = await attachDevice(dDeps, bob.id, { ...bobKeys.device, signedPrekey: bobKeys.prekey(1) });
  const messaging = { messages, devices, users, notifier, retentionDays: 30, now: clock.now };
  const send = (prekeyId?: number, clientId: string = randomUUID()) =>
    sendDirect(messaging, { userId: alice.id, deviceDbId: aliceDev.id }, {
      clientId,
      to: bob.id,
      class: 'text',
      envelopes: [
        {
          deviceId: bobDev.deviceId,
          ...(prekeyId !== undefined ? { prekeyId } : {}),
          ephemeralPublicKey: Buffer.alloc(32, 1).toString('base64'),
          nonce: Buffer.alloc(24, 2).toString('base64'),
          ciphertext: Buffer.from('opaque').toString('base64'),
        },
      ],
    });
  return { clock, users, devices, refresh, messages, alice, bob, aliceDev, bobDev, bobKeys, aliceKeys, dDeps, messaging, send };
}

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof AppError ? e.code : String(e);
  }
};

describe('Phase 13: signed prekeys on the device', () => {
  it('stores a valid prekey at registration and lists only its public part', async () => {
    const env = await setup();
    expect(env.bobDev.signedPrekey?.id).toBe(1);
    const list = await listPublicDevices({ users: env.users, devices: env.devices }, env.bob.id);
    expect(list[0]?.signedPrekey).toEqual({ id: 1, publicKey: env.bobDev.signedPrekey?.publicKey, signature: env.bobDev.signedPrekey?.signature });
    expect(JSON.stringify(list)).not.toContain('retired');
  });

  it('a device without a prekey keeps working and lists none', async () => {
    const env = await setup();
    const carol = await env.users.create({ email: 'c@example.com', displayName: 'C' });
    await attachDevice(env.dDeps, carol.id, await makeDevice('Old app'));
    const list = await listPublicDevices({ users: env.users, devices: env.devices }, carol.id);
    expect(list).toHaveLength(1);
    expect(list[0]).not.toHaveProperty('signedPrekey');
  });

  it('refuses a registration prekey that the device did not sign', async () => {
    const env = await setup();
    const k = await makeDeviceWithPrekeys('Evil');
    const user = await env.users.create({ email: 'e@example.com', displayName: 'E' });
    expect(await code(attachDevice(env.dDeps, user.id, { ...k.device, signedPrekey: k.prekey(1, 'other') }))).toBe('invalid_prekey');
  });

  it('rotate: first answer has no retiredAt, the next one has', async () => {
    const env = await setup();
    env.clock.advanceMs(8 * 24 * HOUR);
    const first = await rotateSignedPrekey(env.dDeps, env.bobDev.id, env.bobKeys.prekey(2));
    expect(first.signedPrekey.id).toBe(2);
    expect(first.retiredAt).toBe(env.clock.now().toISOString());
    const rec = await env.devices.findActiveById(env.bobDev.id);
    expect(rec?.signedPrekey?.id).toBe(2);
    expect(rec?.retiredPrekeys?.map((p) => p.id)).toEqual([1]);
  });

  it('rotate: bad signature, reused id and a revoked device are refused', async () => {
    const env = await setup();
    expect(await code(rotateSignedPrekey(env.dDeps, env.bobDev.id, env.bobKeys.prekey(2, 'other')))).toBe('invalid_prekey');
    expect(await code(rotateSignedPrekey(env.dDeps, env.bobDev.id, env.bobKeys.prekey(1)))).toBe('prekey_id_reused');
    expect(await code(rotateSignedPrekey(env.dDeps, env.bobDev.id, { id: 0, publicKey: 'x', signature: 'y' }))).toBe('invalid_prekey');
    await env.devices.revoke(env.bobDev.id, env.clock.now());
    expect(await code(rotateSignedPrekey(env.dDeps, env.bobDev.id, env.bobKeys.prekey(2)))).toBe('session_revoked');
  });

  it('drops retired entries older than the accept window on the next rotation', async () => {
    const env = await setup();
    await rotateSignedPrekey(env.dDeps, env.bobDev.id, env.bobKeys.prekey(2));
    env.clock.advanceMs(2 * 24 * HOUR);
    await rotateSignedPrekey(env.dDeps, env.bobDev.id, env.bobKeys.prekey(3));
    const rec = await env.devices.findActiveById(env.bobDev.id);
    expect(rec?.retiredPrekeys?.map((p) => p.id)).toEqual([2]);
  });

  it('a fresh login of the same device starts a fresh prekey history', async () => {
    const env = await setup();
    await rotateSignedPrekey(env.dDeps, env.bobDev.id, env.bobKeys.prekey(2));
    await attachDevice(env.dDeps, env.bob.id, { ...env.bobKeys.device, signedPrekey: env.bobKeys.prekey(1) });
    const rec = await env.devices.findActiveById(env.bobDev.id);
    expect(rec?.signedPrekey?.id).toBe(1);
    expect(rec?.retiredPrekeys).toBeUndefined();
  });
});

describe('Phase 13: sendDirect checks the prekey id', () => {
  it('accepts the current prekey, none (v1), and keeps prekeyId on the stored envelope', async () => {
    const env = await setup();
    await env.send(1);
    await env.send(undefined);
    const got = await syncMessages(env.messaging, { userId: env.bob.id, deviceDbId: env.bobDev.id }, { afterSeq: 0 });
    expect(got.messages.map((m) => m.envelopes?.[0]?.prekeyId)).toEqual([1, undefined]);
  });

  it('accepts a retired prekey for 24 h, then answers prekey_stale', async () => {
    const env = await setup();
    await rotateSignedPrekey(env.dDeps, env.bobDev.id, env.bobKeys.prekey(2));
    env.clock.advanceMs(23 * HOUR);
    expect(await code(env.send(1))).toBe('ok');
    env.clock.advanceMs(2 * HOUR);
    expect(await code(env.send(1))).toBe('prekey_stale');
    expect(await code(env.send(2))).toBe('ok');
    expect(PREKEY.acceptRetiredSeconds).toBe(24 * 3600);
  });

  it('answers prekey_stale for an id the device never had', async () => {
    const env = await setup();
    expect(await code(env.send(99))).toBe('prekey_stale');
  });
});
