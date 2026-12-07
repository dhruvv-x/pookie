import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pushTokenSchema } from '@pookie/shared';
import type { RegisterDevice } from '@pookie/shared';
import type { Notifier } from './realtime/notifier';
import type { MessagingDeps } from './services/messaging';
import { sendDirect } from './services/messaging';
import { buildWakeMessage, createExpoPushSender } from './services/push';
import type { PushSender } from './services/push';
import { makeDevice } from './tests/helpers';
import { MemoryMessageStore } from './tests/memoryMessages';
import { MemoryDeviceStore, MemoryUserStore } from './tests/memoryStores';

const ALICE = 'a'.repeat(24);
const BOB = 'b'.repeat(24);
const TOKEN_1 = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
const TOKEN_2 = 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]';

async function addDevice(devices: MemoryDeviceStore, userId: string) {
  const reg: RegisterDevice = await makeDevice();
  const rec = await devices.create(userId, reg.deviceId, reg, new Date());
  return { id: rec.id, uuid: reg.deviceId };
}

describe('pushTokenSchema', () => {
  it('accepts Expo tokens and null, rejects anything else', () => {
    expect(pushTokenSchema.safeParse({ token: TOKEN_1 }).success).toBe(true);
    expect(pushTokenSchema.safeParse({ token: 'ExpoPushToken[abcdefghij]' }).success).toBe(true);
    expect(pushTokenSchema.safeParse({ token: null }).success).toBe(true);
    expect(pushTokenSchema.safeParse({ token: 'not-a-token' }).success).toBe(false);
    expect(pushTokenSchema.safeParse({ token: 'ExponentPushToken[<script>]' }).success).toBe(false);
    expect(pushTokenSchema.safeParse({}).success).toBe(false);
  });
});

describe('wake payload', () => {
  it('is the constant data-only message and carries no content, sender or conversation', () => {
    const m = buildWakeMessage(TOKEN_1);
    expect(m).toEqual({ to: TOKEN_1, data: { type: 'sync' }, priority: 'high', ttl: 3600, _contentAvailable: true });
    expect(Object.keys(m).sort()).toEqual(['_contentAvailable', 'data', 'priority', 'to', 'ttl']);
    // no visible notification fields at all
    for (const k of ['title', 'body', 'subtitle', 'sound', 'badge', 'channelId']) expect(m).not.toHaveProperty(k);
  });
});

describe('device store push tokens', () => {
  it('moves a token to ONE device, clears it, and refuses revoked devices', async () => {
    const devices = new MemoryDeviceStore();
    const a = await addDevice(devices, ALICE);
    const b = await addDevice(devices, BOB);
    expect(await devices.setPushToken(a.id, TOKEN_1)).toBe(true);
    expect(await devices.setPushToken(b.id, TOKEN_1)).toBe(true); // same phone, new account
    expect((await devices.findActiveById(a.id))?.fcmToken).toBeUndefined();
    expect((await devices.findActiveById(b.id))?.fcmToken).toBe(TOKEN_1);
    expect(await devices.setPushToken(b.id, null)).toBe(true);
    expect((await devices.findActiveById(b.id))?.fcmToken).toBeUndefined();
    await devices.revoke(a.id, new Date());
    expect(await devices.setPushToken(a.id, TOKEN_2)).toBe(false);
  });
});

describe('createExpoPushSender', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const ok = (data: unknown[] = []) => ({ ok: true, status: 200, json: async () => ({ data }) });

  async function setup() {
    const devices = new MemoryDeviceStore();
    const a1 = await addDevice(devices, ALICE);
    const a2 = await addDevice(devices, ALICE);
    const a3 = await addDevice(devices, ALICE); // no token
    await devices.setPushToken(a1.id, TOKEN_1);
    await devices.setPushToken(a2.id, TOKEN_2);
    const calls: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    let reply: () => ReturnType<typeof ok> = () => ok([{ status: 'ok' }, { status: 'ok' }]);
    const fetchFn = vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return reply();
    });
    return { devices, a1, a2, a3, calls, fetchFn, setReply: (r: typeof reply) => (reply = r) };
  }

  it('sends one data-only message per device that has a token, nothing else', async () => {
    const s = await setup();
    const push = createExpoPushSender({ devices: s.devices, fetchFn: s.fetchFn, accessToken: 'secret' });
    push.wake(ALICE);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]?.body).toEqual([buildWakeMessage(TOKEN_1), buildWakeMessage(TOKEN_2)]);
    expect(s.calls[0]?.headers['authorization']).toBe('Bearer secret');
    expect(JSON.stringify(s.calls[0]?.body)).not.toMatch(/conversation|sender|message|text/i);
  });

  it('skips the excluded device and pushes nothing for users without tokens', async () => {
    const s = await setup();
    const push = createExpoPushSender({ devices: s.devices, fetchFn: s.fetchFn });
    push.wake(ALICE, s.a1.id);
    push.wake(BOB);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.calls).toHaveLength(1);
    expect((s.calls[0]?.body as { to: string }[]).map((m) => m.to)).toEqual([TOKEN_2]);
  });

  it('coalesces a burst into one leading and one trailing push', async () => {
    const s = await setup();
    const push = createExpoPushSender({ devices: s.devices, fetchFn: s.fetchFn, coalesceMs: 3000 });
    for (let i = 0; i < 10; i++) push.wake(ALICE);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.calls).toHaveLength(2); // trailing: the last message is never left without a wake-up
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.calls).toHaveLength(2);
    push.wake(ALICE); // window closed -> immediate again
    await vi.advanceTimersByTimeAsync(0);
    expect(s.calls).toHaveLength(3);
  });

  it('forgets tokens the push service reports as DeviceNotRegistered', async () => {
    const s = await setup();
    s.setReply(() =>
      ok([{ status: 'ok' }, { status: 'error', details: { error: 'DeviceNotRegistered' } }]),
    );
    const push = createExpoPushSender({ devices: s.devices, fetchFn: s.fetchFn });
    push.wake(ALICE);
    await vi.advanceTimersByTimeAsync(0);
    expect((await s.devices.findActiveById(s.a1.id))?.fcmToken).toBe(TOKEN_1);
    expect((await s.devices.findActiveById(s.a2.id))?.fcmToken).toBeUndefined();
  });

  it('never throws into the caller when the push service is down', async () => {
    const s = await setup();
    const fetchFn = vi.fn(async () => {
      throw new Error('network down');
    });
    const push = createExpoPushSender({ devices: s.devices, fetchFn });
    expect(() => push.wake(ALICE)).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchFn).toHaveBeenCalled();
  });

  it('does nothing when disabled', async () => {
    const s = await setup();
    createExpoPushSender({ devices: s.devices, fetchFn: s.fetchFn, disabled: true }).wake(ALICE);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.fetchFn).not.toHaveBeenCalled();
  });
});

describe('sendDirect wakes devices', () => {
  const b64 = (n: number): string => Buffer.alloc(n, 1).toString('base64');
  const envelope = (deviceId: string) => ({ deviceId, ephemeralPublicKey: b64(32), nonce: b64(24), ciphertext: 'AAAA' });

  async function world() {
    const users = new MemoryUserStore();
    for (const [id, email] of [[ALICE, 'a@x.io'], [BOB, 'b@x.io']] as const) {
      users.users.set(id, { id, email, displayName: email, about: '' });
    }
    const devices = new MemoryDeviceStore();
    const store = new MemoryMessageStore();
    const wakes: { userId: string; except?: string | undefined }[] = [];
    const push: PushSender = { wake: (userId, except) => wakes.push({ userId, except }) };
    const notifier: Notifier = { newMessage: () => undefined, status: () => undefined, typing: () => undefined, sessionRevoked: () => undefined };
    const deps: MessagingDeps = { messages: store, devices, users, notifier, push, retentionDays: 30 };
    return { deps, devices, wakes, alice1: await addDevice(devices, ALICE), alice2: await addDevice(devices, ALICE), bob1: await addDevice(devices, BOB) };
  }

  it('wakes the recipient and the sender\'s other devices, once per stored message', async () => {
    const w = await world();
    const ctx = { userId: ALICE, deviceDbId: w.alice1.id };
    const raw = { clientId: 'client-0001', to: BOB, class: 'text', envelopes: [envelope(w.bob1.uuid), envelope(w.alice2.uuid)] };
    await sendDirect(w.deps, ctx, raw);
    expect(w.wakes).toEqual([{ userId: BOB, except: undefined }, { userId: ALICE, except: w.alice1.id }]);
    await sendDirect(w.deps, ctx, raw); // retry with same clientId: nothing new stored, nothing pushed
    expect(w.wakes).toHaveLength(2);
  });

  it('does not wake a recipient who blocked the sender (sender cannot tell)', async () => {
    const w = await world();
    const blocked = vi.spyOn(w.deps.messages, 'isBlocked').mockResolvedValue(true);
    await sendDirect(w.deps, { userId: ALICE, deviceDbId: w.alice1.id }, {
      clientId: 'client-0002', to: BOB, class: 'text', envelopes: [envelope(w.bob1.uuid), envelope(w.alice2.uuid)],
    });
    expect(blocked).toHaveBeenCalled();
    expect(w.wakes).toHaveLength(0);
  });
});
