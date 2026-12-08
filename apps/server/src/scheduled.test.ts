import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SCHEDULE_LIMITS } from '@pookie/shared';
import type { ScheduleStatus } from '@pookie/shared';
import type { Notifier } from './realtime/notifier';
import { createGroup, removeOrLeaveGroup } from './services/groups';
import { syncMessages } from './services/messaging';
import { cancelScheduled, listScheduled, releaseDue, replaceScheduled, scheduleMessage } from './services/scheduled';
import type { MessageStore } from './stores/types';
import { MemoryMessageStore } from './tests/memoryMessages';
import { MemoryDeviceStore, MemoryGroupStore, MemoryScheduledStore, MemoryUserStore } from './tests/memoryStores';
import { makeClock, makeDevice } from './tests/helpers';
import { AppError } from './utils/errors';

const MIN = 60_000;

function envelope(deviceId: string) {
  return {
    deviceId,
    ephemeralPublicKey: Buffer.alloc(32, 1).toString('base64'),
    nonce: Buffer.alloc(24, 2).toString('base64'),
    ciphertext: Buffer.from('opaque-ciphertext').toString('base64'),
  };
}

function groupPayload(epoch: number, chainIndex = 0) {
  return {
    senderKeyEpoch: epoch,
    chainIndex,
    nonce: Buffer.alloc(24, 1).toString('base64'),
    ciphertext: Buffer.from('opaque-group-ciphertext').toString('base64'),
    signature: Buffer.alloc(64, 2).toString('base64'),
  };
}

async function setup(messagesOverride?: (m: MemoryMessageStore) => MessageStore) {
  const clock = makeClock();
  const users = new MemoryUserStore();
  const devices = new MemoryDeviceStore();
  const groups = new MemoryGroupStore();
  const memMessages = new MemoryMessageStore();
  const messages = messagesOverride ? messagesOverride(memMessages) : memMessages;
  const scheduled = new MemoryScheduledStore();
  scheduled.now = clock.now;
  const updates: Array<{ userId: string; clientId: string; status: ScheduleStatus; failureReason?: string }> = [];
  const notifier: Notifier = {
    newMessage() {},
    status() {},
    typing() {},
    groupChanged() {},
    sessionRevoked() {},
    scheduleChanged(userId, p) {
      updates.push({ userId, ...p });
    },
  };
  const alice = await users.create({ email: 'alice@example.com', displayName: 'Alice' });
  const bob = await users.create({ email: 'bob@example.com', displayName: 'Bob' });
  const charlie = await users.create({ email: 'charlie@example.com', displayName: 'Charlie' });
  const aliceDev = await devices.create(alice.id, randomUUID(), await makeDevice('Alice1'), clock.now());
  const bobDev = await devices.create(bob.id, randomUUID(), await makeDevice('Bob1'), clock.now());
  await devices.create(charlie.id, randomUUID(), await makeDevice('Charlie1'), clock.now());
  const sDeps = { scheduled, devices, now: clock.now };
  const messaging = { messages, groups, devices, users, notifier, retentionDays: 30, now: clock.now };
  const rDeps = { scheduled, messaging, now: clock.now };
  const gDeps = { groups, users, devices, messages, now: clock.now };
  const ctx = { userId: alice.id, deviceDbId: aliceDev.id };
  const at = (ms: number) => new Date(clock.now().getTime() + ms).toISOString();
  return { clock, users, devices, groups, memMessages, scheduled, updates, alice, bob, charlie, aliceDev, bobDev, sDeps, rDeps, gDeps, ctx, at };
}

function directBody(env: Awaited<ReturnType<typeof setup>>, when: string, clientId = randomUUID()) {
  return {
    kind: 'direct',
    clientId,
    to: env.bob.id,
    class: 'text',
    envelopes: [envelope(env.bobDev.deviceId)],
    scheduledFor: when,
  };
}

describe('Phase 11b: scheduled messages', () => {
  it('stores ciphertext, never returns it, and is idempotent on clientId', async () => {
    const env = await setup();
    const body = directBody(env, env.at(10 * MIN));
    const first = await scheduleMessage(env.sDeps, env.ctx, body);
    expect(first.created).toBe(true);
    expect(first.item).toMatchObject({ clientId: body.clientId, kind: 'direct', to: env.bob.id, status: 'pending' });
    expect(JSON.stringify(first.item)).not.toContain('ciphertext');
    const again = await scheduleMessage(env.sDeps, env.ctx, body);
    expect(again.created).toBe(false);
    expect(env.scheduled.items).toHaveLength(1);
    const list = await listScheduled(env.sDeps, env.ctx);
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain('ciphertext');
  });

  it('rejects bad times, control messages, yourself and too many pending items', async () => {
    const env = await setup();
    await expect(scheduleMessage(env.sDeps, env.ctx, directBody(env, env.at(5_000)))).rejects.toMatchObject({
      code: 'schedule_too_soon',
    });
    await expect(
      scheduleMessage(env.sDeps, env.ctx, directBody(env, env.at((SCHEDULE_LIMITS.maxDelayDays + 1) * 86_400_000))),
    ).rejects.toMatchObject({ code: 'schedule_too_far' });
    await expect(
      scheduleMessage(env.sDeps, env.ctx, { ...directBody(env, env.at(10 * MIN)), class: 'control' }),
    ).rejects.toBeInstanceOf(AppError);
    await expect(
      scheduleMessage(env.sDeps, env.ctx, { ...directBody(env, env.at(10 * MIN)), to: env.alice.id }),
    ).rejects.toBeInstanceOf(AppError);
    for (let i = 0; i < SCHEDULE_LIMITS.maxPendingPerUser; i++) {
      await scheduleMessage(env.sDeps, env.ctx, directBody(env, env.at(10 * MIN)));
    }
    await expect(scheduleMessage(env.sDeps, env.ctx, directBody(env, env.at(10 * MIN)))).rejects.toMatchObject({
      code: 'too_many_scheduled',
    });
  });

  it('releases a direct message at its time through the normal send path and deletes the ciphertext', async () => {
    const env = await setup();
    const body = directBody(env, env.at(10 * MIN));
    await scheduleMessage(env.sDeps, env.ctx, body);

    expect(await releaseDue(env.rDeps)).toBe(0); // not due yet
    env.clock.advanceMs(11 * MIN);
    expect(await releaseDue(env.rDeps)).toBe(1);

    const inbox = await syncMessages(env.rDeps.messaging, { userId: env.bob.id, deviceDbId: env.bobDev.id }, { afterSeq: 0 });
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]?.clientId).toBe(body.clientId);
    const rec = env.scheduled.items[0]!;
    expect(rec.status).toBe('sent');
    expect(rec.envelopes).toBeUndefined();
    expect(env.updates).toEqual([{ userId: env.alice.id, clientId: body.clientId, status: 'sent' }]);

    expect(await releaseDue(env.rDeps)).toBe(0); // nothing is sent twice
    const still = await syncMessages(env.rDeps.messaging, { userId: env.bob.id, deviceDbId: env.bobDev.id }, { afterSeq: 0 });
    expect(still.messages).toHaveLength(1);
  });

  it('fails with device_set_changed when the recipient got a new device after scheduling', async () => {
    const env = await setup();
    const body = directBody(env, env.at(10 * MIN));
    await scheduleMessage(env.sDeps, env.ctx, body);
    await env.devices.create(env.bob.id, randomUUID(), await makeDevice('Bob2'), env.clock.now());
    env.clock.advanceMs(11 * MIN);
    await releaseDue(env.rDeps);
    const rec = env.scheduled.items[0]!;
    expect(rec.status).toBe('failed');
    expect(rec.failureReason).toBe('device_set_changed');
    expect(rec.envelopes).toBeUndefined();
    expect(env.updates[0]).toMatchObject({ status: 'failed', failureReason: 'device_set_changed' });
    expect(env.memMessages.rows).toHaveLength(0);
  });

  it('fails with sender_device_revoked when the sending device logged out', async () => {
    const env = await setup();
    await scheduleMessage(env.sDeps, env.ctx, directBody(env, env.at(10 * MIN)));
    await env.devices.revoke(env.aliceDev.id, env.clock.now());
    env.clock.advanceMs(11 * MIN);
    await releaseDue(env.rDeps);
    expect(env.scheduled.items[0]).toMatchObject({ status: 'failed', failureReason: 'sender_device_revoked' });
  });

  it('a blocked sender looks like a normal send and nothing reaches the recipient', async () => {
    const env = await setup();
    env.memMessages.block(env.bob.id, env.alice.id);
    await scheduleMessage(env.sDeps, env.ctx, directBody(env, env.at(10 * MIN)));
    env.clock.advanceMs(11 * MIN);
    await releaseDue(env.rDeps);
    expect(env.scheduled.items[0]?.status).toBe('sent');
    expect(env.memMessages.rows).toHaveLength(0);
  });

  it('group: releases under the current epoch, fails with epoch_changed after a member was removed', async () => {
    const env = await setup();
    const g = await createGroup(env.gDeps, env.alice.id, { memberIds: [env.bob.id, env.charlie.id] });
    const sent = {
      kind: 'group',
      clientId: randomUUID(),
      groupId: g.id,
      class: 'text',
      payload: groupPayload(0),
      scheduledFor: env.at(10 * MIN),
    };
    const stale = { ...sent, clientId: randomUUID(), payload: groupPayload(0, 1) };
    await scheduleMessage(env.sDeps, env.ctx, sent);
    env.clock.advanceMs(11 * MIN);
    await releaseDue(env.rDeps);
    expect(env.scheduled.items[0]?.status).toBe('sent');
    expect(env.memMessages.rows.filter((r) => r.kind === 'group').length).toBeGreaterThan(0);

    await scheduleMessage(env.sDeps, env.ctx, { ...stale, scheduledFor: env.at(10 * MIN) });
    await removeOrLeaveGroup(env.gDeps, env.alice.id, g.id, env.charlie.id); // epoch 0 -> 1
    env.clock.advanceMs(11 * MIN);
    await releaseDue(env.rDeps);
    const second = env.scheduled.items.find((i) => i.clientId === stale.clientId)!;
    expect(second).toMatchObject({ status: 'failed', failureReason: 'epoch_changed' });
    expect(second.groupPayload).toBeUndefined();
  });

  it('cancel stops the release and drops the ciphertext; sent items cannot be cancelled', async () => {
    const env = await setup();
    const a = directBody(env, env.at(10 * MIN));
    const b = directBody(env, env.at(10 * MIN));
    await scheduleMessage(env.sDeps, env.ctx, a);
    await scheduleMessage(env.sDeps, env.ctx, b);
    const cancelled = await cancelScheduled(env.sDeps, env.ctx, a.clientId);
    expect(cancelled.status).toBe('cancelled');
    expect((await cancelScheduled(env.sDeps, env.ctx, a.clientId)).status).toBe('cancelled'); // idempotent
    expect(env.scheduled.items.find((i) => i.clientId === a.clientId)?.envelopes).toBeUndefined();
    env.clock.advanceMs(11 * MIN);
    expect(await releaseDue(env.rDeps)).toBe(1);
    await expect(cancelScheduled(env.sDeps, env.ctx, b.clientId)).rejects.toMatchObject({ code: 'already_sent' });
    await expect(cancelScheduled(env.sDeps, env.ctx, 'does-not-exist')).rejects.toMatchObject({ status: 404 });
  });

  it('edit replaces ciphertext and time of a pending item, but not the recipient', async () => {
    const env = await setup();
    const body = directBody(env, env.at(10 * MIN));
    await scheduleMessage(env.sDeps, env.ctx, body);
    const later = env.at(60 * MIN);
    const edited = await replaceScheduled(env.sDeps, env.ctx, body.clientId, { ...body, scheduledFor: later });
    expect(edited.scheduledFor).toBe(later);
    env.clock.advanceMs(11 * MIN);
    expect(await releaseDue(env.rDeps)).toBe(0); // moved to later
    await expect(
      replaceScheduled(env.sDeps, env.ctx, body.clientId, { ...body, scheduledFor: later, to: env.charlie.id }),
    ).rejects.toBeInstanceOf(AppError);
    await expect(
      replaceScheduled(env.sDeps, env.ctx, 'another-client-id', { ...body, scheduledFor: later }),
    ).rejects.toBeInstanceOf(AppError);
    env.clock.advanceMs(60 * MIN);
    await releaseDue(env.rDeps);
    await expect(replaceScheduled(env.sDeps, env.ctx, body.clientId, { ...body, scheduledFor: env.at(10 * MIN) })).rejects.toMatchObject({
      code: 'not_pending',
    });
  });

  it('a temporary error is retried later and eventually succeeds; the lease prevents double claims', async () => {
    let failures = 1;
    const env = await setup((m) => {
      const orig = m.addCopy.bind(m);
      m.addCopy = async (copy) => {
        if (failures-- > 0) throw new Error('database hiccup');
        return orig(copy);
      };
      return m;
    });
    await scheduleMessage(env.sDeps, env.ctx, directBody(env, env.at(10 * MIN)));
    env.clock.advanceMs(11 * MIN);
    expect(await releaseDue(env.rDeps)).toBe(1);
    expect(env.scheduled.items[0]).toMatchObject({ status: 'pending', attempts: 1 });
    expect(await releaseDue(env.rDeps)).toBe(0); // waiting for the retry time
    env.clock.advanceMs(2 * MIN);
    expect(await releaseDue(env.rDeps)).toBe(1);
    expect(env.scheduled.items[0]?.status).toBe('sent');

    const claimEnv = await setup();
    await scheduleMessage(claimEnv.sDeps, claimEnv.ctx, directBody(claimEnv, claimEnv.at(10 * MIN)));
    claimEnv.clock.advanceMs(11 * MIN);
    expect(await claimEnv.scheduled.claimDue(claimEnv.clock.now(), 120_000)).not.toBeNull();
    expect(await claimEnv.scheduled.claimDue(claimEnv.clock.now(), 120_000)).toBeNull();
  });

  it('purges old finished items but keeps pending ones', async () => {
    const env = await setup();
    const done = directBody(env, env.at(10 * MIN));
    await scheduleMessage(env.sDeps, env.ctx, done);
    await scheduleMessage(env.sDeps, env.ctx, directBody(env, env.at(20 * 86_400_000)));
    env.clock.advanceMs(11 * MIN);
    await releaseDue(env.rDeps);
    env.clock.advanceMs(8 * 86_400_000);
    expect(await env.scheduled.purgeFinished(new Date(env.clock.now().getTime() - 7 * 86_400_000))).toBe(1);
    expect(env.scheduled.items).toHaveLength(1);
    expect(env.scheduled.items[0]?.status).toBe('pending');
  });
});
