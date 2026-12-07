import { beforeEach, describe, expect, it } from 'vitest';
import type { DeliveryStatus, RegisterDevice, WireMessage } from '@pookie/shared';
import { SOCKET_LIMITS, registerHandlers } from './realtime/handlers';
import type { SocketLike } from './realtime/handlers';
import type { EventLimiter } from './realtime/limiter';
import type { Notifier } from './realtime/notifier';
import type { AuthContext } from './services/authn';
import type { MessagingDeps } from './services/messaging';
import { ackDelivered, markRead, sendDirect, sendTyping, syncMessages } from './services/messaging';
import { makeDevice } from './tests/helpers';
import { MemoryMessageStore } from './tests/memoryMessages';
import { MemoryDeviceStore, MemoryUserStore } from './tests/memoryStores';

const ALICE = 'a'.repeat(24);
const BOB = 'b'.repeat(24);
const GHOST = 'c'.repeat(24);

const b64 = (n: number): string => Buffer.alloc(n, 1).toString('base64');
const envelope = (deviceId: string) => ({
  deviceId,
  ephemeralPublicKey: b64(32),
  nonce: b64(24),
  ciphertext: 'AAAA',
});

const code = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
};

interface Recorded {
  news: { userId: string; message: WireMessage; except?: string | undefined }[];
  statuses: { userId: string; p: { messageId: string; clientId: string; status: DeliveryStatus; by: string } }[];
  typing: { userId: string; p: { from: string; isTyping: boolean } }[];
}

interface World {
  deps: MessagingDeps;
  store: MemoryMessageStore;
  rec: Recorded;
  alice1: { ctx: AuthContext; uuid: string };
  alice2: { ctx: AuthContext; uuid: string };
  bob1: { ctx: AuthContext; uuid: string };
  devices: MemoryDeviceStore;
}

async function addDevice(devices: MemoryDeviceStore, userId: string) {
  const reg: RegisterDevice = await makeDevice();
  const rec = await devices.create(userId, reg.deviceId, reg, new Date());
  return { ctx: { userId, deviceDbId: rec.id }, uuid: reg.deviceId };
}

async function world(): Promise<World> {
  const users = new MemoryUserStore();
  for (const [id, email] of [[ALICE, 'a@x.io'], [BOB, 'b@x.io']] as const) {
    users.users.set(id, { id, email, displayName: email, about: '' });
  }
  const devices = new MemoryDeviceStore();
  const store = new MemoryMessageStore();
  const rec: Recorded = { news: [], statuses: [], typing: [] };
  const notifier: Notifier = {
    newMessage: (userId, message, except) => rec.news.push({ userId, message, except }),
    status: (userId, p) => rec.statuses.push({ userId, p }),
    typing: (userId, p) => rec.typing.push({ userId, p }),
    sessionRevoked: () => undefined,
  };
  const deps: MessagingDeps = { messages: store, devices, users, notifier, retentionDays: 30 };
  return {
    deps,
    store,
    rec,
    devices,
    alice1: await addDevice(devices, ALICE),
    alice2: await addDevice(devices, ALICE),
    bob1: await addDevice(devices, BOB),
  };
}

let w: World;
beforeEach(async () => {
  w = await world();
});

const send = (clientId = 'client-0001', over: Record<string, unknown> = {}) =>
  sendDirect(w.deps, w.alice1.ctx, {
    clientId,
    to: BOB,
    class: 'text',
    envelopes: [envelope(w.bob1.uuid), envelope(w.alice2.uuid)],
    ...over,
  });

describe('sendDirect', () => {
  it('fans out one inbox entry per user, each with only its own envelopes', async () => {
    const r = await send();
    expect(r.seq).toBeGreaterThan(0);

    const bobInbox = await syncMessages(w.deps, w.bob1.ctx, { afterSeq: 0 });
    expect(bobInbox.messages).toHaveLength(1);
    expect(bobInbox.messages[0]?.envelopes?.map((e) => e.deviceId)).toEqual([w.bob1.uuid]);
    expect(bobInbox.messages[0]?.conversationId).toBe(`d:${ALICE}:${BOB}`);

    const aliceInbox = await syncMessages(w.deps, w.alice2.ctx, { afterSeq: 0 });
    expect(aliceInbox.messages[0]?.envelopes?.map((e) => e.deviceId)).toEqual([w.alice2.uuid]);
    expect(aliceInbox.messages[0]?.messageId).toBe(bobInbox.messages[0]?.messageId);
  });

  it('pushes live to the recipient and to the sender\'s OTHER devices only', async () => {
    await send();
    expect(w.rec.news.map((n) => n.userId).sort()).toEqual([ALICE, BOB].sort());
    const own = w.rec.news.find((n) => n.userId === ALICE);
    expect(own?.except).toBe(w.alice1.ctx.deviceDbId);
  });

  it('is idempotent on clientId: same messageId, no second push', async () => {
    const a = await send('client-retry');
    const b = await send('client-retry');
    expect(b.messageId).toBe(a.messageId);
    expect(b.seq).toBe(a.seq);
    expect(w.rec.news).toHaveLength(2);
    expect((await syncMessages(w.deps, w.bob1.ctx, { afterSeq: 0 })).messages).toHaveLength(1);
  });

  it('works with a single sender device (no own copy, seq 0)', async () => {
    await w.devices.revoke(w.alice2.ctx.deviceDbId, new Date());
    const r = await send('client-solo01', { envelopes: [envelope(w.bob1.uuid)] });
    expect(r.seq).toBe(0);
    expect(w.rec.news).toHaveLength(1);
  });

  it('rejects an envelope set that is not exactly the current device set', async () => {
    expect(await code(send('client-0002', { envelopes: [envelope(w.bob1.uuid)] }))).toBe('device_set_changed');
    const stranger = '11111111-1111-4111-8111-111111111111';
    expect(
      await code(send('client-0003', { envelopes: [envelope(w.bob1.uuid), envelope(w.alice2.uuid), envelope(stranger)] })),
    ).toBe('device_set_changed');
    // the sending device itself must not get an envelope
    expect(
      await code(send('client-0004', { envelopes: [envelope(w.bob1.uuid), envelope(w.alice2.uuid), envelope(w.alice1.uuid)] })),
    ).toBe('device_set_changed');
    expect(
      await code(send('client-0005', { envelopes: [envelope(w.bob1.uuid), envelope(w.bob1.uuid), envelope(w.alice2.uuid)] })),
    ).toBe('bad_request');
  });

  it('rejects bad input, self messages and unknown recipients', async () => {
    expect(await code(send('x'))).toBe('bad_request');
    expect(await code(send('client-0006', { to: ALICE }))).toBe('bad_request');
    expect(await code(send('client-0007', { to: GHOST }))).toBe('recipient_not_found');
  });

  it('refuses a revoked sender device', async () => {
    await w.devices.revoke(w.alice1.ctx.deviceDbId, new Date());
    expect(await code(send())).toBe('session_revoked');
  });

  it('a blocked sender gets a normal ack but nothing is delivered', async () => {
    w.store.block(BOB, ALICE);
    const r = await send();
    expect(r.messageId).toBeTruthy();
    expect(w.rec.news).toHaveLength(0);
    expect(w.store.rows).toHaveLength(0);
  });

  it('caps expiry at the retention period and honours shorter disappearing timers', async () => {
    const secondsLeft = (clientId: string): number => {
      const row = w.store.rows.find((r) => r.clientId === clientId && r.owner === BOB);
      return (new Date(row!.expiresAt!).getTime() - Date.now()) / 1000;
    };
    await send('client-ttl001', { expiresInSeconds: 86_400 });
    await send('client-ttl002');
    await send('client-ttl003', { expiresInSeconds: 7_776_000 }); // 90 days > 30-day retention
    expect(secondsLeft('client-ttl001')).toBeGreaterThan(86_300);
    expect(secondsLeft('client-ttl001')).toBeLessThanOrEqual(86_400);
    expect(secondsLeft('client-ttl002')).toBeGreaterThan(30 * 86_400 - 100);
    expect(secondsLeft('client-ttl003')).toBeLessThanOrEqual(30 * 86_400);
  });
});

describe('control messages (Phase 7: edit / delete / reaction / timer)', () => {
  it('are stored and fanned out like any message, with only the coarse class "control"', async () => {
    await send('ctrl-reaction1', { class: 'control' });
    await send('ctrl-delete001', { class: 'control' });

    const bob = await syncMessages(w.deps, w.bob1.ctx, { afterSeq: 0 });
    expect(bob.messages.map((m) => m.class)).toEqual(['control', 'control']);
    // the server has no field that tells an edit from a delete or a reaction
    expect(Object.keys(bob.messages[0] ?? {}).sort()).toEqual(
      ['class', 'clientId', 'conversationId', 'createdAt', 'envelopes', 'expiresAt', 'kind', 'messageId', 'sender', 'senderDevice', 'seq', 'status'].sort(),
    );
    const alice2 = await syncMessages(w.deps, w.alice2.ctx, { afterSeq: 0 });
    expect(alice2.messages).toHaveLength(2); // the sender's other device gets them too
  });

  it('are idempotent on clientId, so a retried reaction is not delivered twice', async () => {
    await send('ctrl-retry0001', { class: 'control' });
    await send('ctrl-retry0001', { class: 'control' });
    expect((await syncMessages(w.deps, w.bob1.ctx, { afterSeq: 0 })).messages).toHaveLength(1);
    expect(w.rec.news).toHaveLength(2);
  });

  it('only the three coarse classes exist: a real type name is rejected, so it cannot leak', async () => {
    for (const bad of ['edit', 'delete', 'reaction', 'timer', 'poll']) {
      expect(await code(send(`bad-class-${bad}`, { class: bad }))).toBe('bad_request');
    }
  });

  it('a "24 hours" and "7 days" disappearing timer sets expiresAt, "off" keeps the retention', async () => {
    const hourMs = 3_600_000;
    for (const [id, secs] of [['timer-24h0001', 86_400], ['timer-7d00001', 604_800], ['timer-off0001', 0]] as const) {
      await send(id, { expiresInSeconds: secs });
    }
    const msgs = (await syncMessages(w.deps, w.bob1.ctx, { afterSeq: 0 })).messages;
    const hoursLeft = (id: string) => (Date.parse(msgs.find((m) => m.clientId === id)?.expiresAt ?? '') - Date.now()) / hourMs;
    expect(hoursLeft('timer-24h0001')).toBeGreaterThan(23);
    expect(hoursLeft('timer-24h0001')).toBeLessThanOrEqual(24);
    expect(hoursLeft('timer-7d00001')).toBeGreaterThan(24 * 6.9);
    expect(hoursLeft('timer-7d00001')).toBeLessThanOrEqual(24 * 7);
    expect(hoursLeft('timer-off0001')).toBeGreaterThan(24 * 29);
  });
});

describe('sync', () => {
  it('pages with hasMore', async () => {
    for (let i = 0; i < 3; i++) await send(`client-page${i}`);
    const p1 = await syncMessages(w.deps, w.bob1.ctx, { afterSeq: 0, limit: 2 });
    expect(p1.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(p1.hasMore).toBe(true);
    const p2 = await syncMessages(w.deps, w.bob1.ctx, { afterSeq: 2, limit: 2 });
    expect(p2.messages.map((m) => m.seq)).toEqual([3]);
    expect(p2.hasMore).toBe(false);
  });

  it('rejects an invalid cursor', async () => {
    expect(await code(syncMessages(w.deps, w.bob1.ctx, { afterSeq: -1 }))).toBe('bad_request');
  });
});

describe('receipts', () => {
  it('delivered tells the sender once; a repeat is a no-op', async () => {
    const r = await send();
    const [m] = (await syncMessages(w.deps, w.bob1.ctx, { afterSeq: 0 })).messages;
    await ackDelivered(w.deps, w.bob1.ctx, { seqs: [m!.seq] });
    await ackDelivered(w.deps, w.bob1.ctx, { seqs: [m!.seq] });
    expect(w.rec.statuses).toHaveLength(1);
    expect(w.rec.statuses[0]).toMatchObject({
      userId: ALICE,
      p: { messageId: r.messageId, clientId: 'client-0001', status: 'delivered', by: BOB },
    });
  });

  it('the sender cannot "deliver" their own message copy', async () => {
    const r = await send();
    await ackDelivered(w.deps, w.alice2.ctx, { seqs: [r.seq] });
    expect(w.rec.statuses).toHaveLength(0);
  });

  it('read marks everything up to the cursor and tells the sender', async () => {
    await send('client-read01');
    await send('client-read02');
    const conv = `d:${ALICE}:${BOB}`;
    await markRead(w.deps, w.bob1.ctx, { conversationId: conv, upToSeq: 1 });
    expect(w.rec.statuses.map((s) => [s.p.clientId, s.p.status])).toEqual([['client-read01', 'read']]);
    await markRead(w.deps, w.bob1.ctx, { conversationId: conv, upToSeq: 2 });
    expect(w.rec.statuses).toHaveLength(2);
  });

  it('read in someone else\'s conversation changes nothing', async () => {
    await send();
    await markRead(w.deps, w.bob1.ctx, { conversationId: `d:${ALICE}:${GHOST}`, upToSeq: 99 });
    expect(w.rec.statuses).toHaveLength(0);
  });
});

describe('typing', () => {
  it('is forwarded, never stored, and dropped when blocked', async () => {
    await sendTyping(w.deps, w.alice1.ctx, { to: BOB, isTyping: true });
    expect(w.rec.typing).toEqual([{ userId: BOB, p: { from: ALICE, isTyping: true } }]);
    expect(w.store.rows).toHaveLength(0);

    w.store.block(BOB, ALICE);
    await sendTyping(w.deps, w.alice1.ctx, { to: BOB, isTyping: false });
    expect(w.rec.typing).toHaveLength(1);
  });
});

describe('socket handlers', () => {
  function fakeSocket(ctx: AuthContext) {
    const listeners = new Map<string, (...a: unknown[]) => void>();
    const socket: SocketLike = {
      data: { auth: ctx },
      on(event, fn) {
        listeners.set(event, fn);
      },
    };
    const call = (event: string, payload: unknown) =>
      new Promise<unknown>((resolve) => {
        const fn = listeners.get(event);
        if (!fn) throw new Error(`no handler for ${event}`);
        fn(payload, resolve);
        // fire-and-forget events never call ack
        setTimeout(() => resolve('no-ack'), 20);
      });
    return { socket, call };
  }

  const open: EventLimiter = { allow: async () => true };

  it('acks ok with data, and acks errors with the code', async () => {
    const { socket, call } = fakeSocket(w.alice1.ctx);
    registerHandlers(socket, w.deps, open);

    const ok = (await call('message:sendDirect', {
      clientId: 'client-sock01',
      to: BOB,
      class: 'text',
      envelopes: [envelope(w.bob1.uuid), envelope(w.alice2.uuid)],
    })) as { ok: boolean; data?: { messageId: string } };
    expect(ok.ok).toBe(true);
    expect(ok.data?.messageId).toBeTruthy();

    expect(await call('message:sendDirect', { nope: true })).toEqual({ ok: false, error: 'bad_request' });
    expect(await call('sync:request', { afterSeq: 'x' })).toEqual({ ok: false, error: 'bad_request' });
  });

  it('sync over the socket returns the inbox', async () => {
    await send();
    const { socket, call } = fakeSocket(w.bob1.ctx);
    registerHandlers(socket, w.deps, open);
    const r = (await call('sync:request', { afterSeq: 0 })) as { ok: boolean; data: { messages: unknown[] } };
    expect(r.ok).toBe(true);
    expect(r.data.messages).toHaveLength(1);
  });

  it('rate limits per event and says rate_limited', async () => {
    const counts = new Map<string, number>();
    const limiter: EventLimiter = {
      allow: async (key, limit) => {
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        return n <= limit;
      },
    };
    const { socket, call } = fakeSocket(w.bob1.ctx);
    registerHandlers(socket, w.deps, limiter);
    const max = SOCKET_LIMITS['sync:request'].limit;
    for (let i = 0; i < max; i++) await call('sync:request', { afterSeq: 0 });
    expect(await call('sync:request', { afterSeq: 0 })).toEqual({ ok: false, error: 'rate_limited' });
  });

  it('typing is fire-and-forget and routed', async () => {
    const { socket, call } = fakeSocket(w.alice1.ctx);
    registerHandlers(socket, w.deps, open);
    expect(await call('typing', { to: BOB, isTyping: true })).toBeTruthy();
    expect(w.rec.typing).toHaveLength(1);
  });

  it('refuses to register on an unauthenticated socket', () => {
    expect(() => registerHandlers({ data: {}, on: () => undefined }, w.deps, open)).toThrow();
  });
});
