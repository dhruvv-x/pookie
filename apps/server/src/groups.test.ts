import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { groupConversationId } from '@pookie/shared';
import type { DeliveryStatus, WireMessage } from '@pookie/shared';
import type { Notifier } from './realtime/notifier';
import {
  addGroupMembers,
  changeGroupMemberRole,
  createGroup,
  getGroupSummary,
  listGroupDevices,
  listMyGroups,
  removeOrLeaveGroup,
  transferGroupOwnership,
} from './services/groups';
import { sendGroup, syncMessages } from './services/messaging';
import { MemoryMessageStore } from './tests/memoryMessages';
import { MemoryDeviceStore, MemoryGroupStore, MemoryUserStore } from './tests/memoryStores';
import { makeClock, makeDevice } from './tests/helpers';
import { AppError } from './utils/errors';

function makeNotifier() {
  const messages: Array<{ userId: string; msg: WireMessage; except?: string }> = [];
  const groupEvents: Array<{ userId: string; groupId: string; epoch: number; change: string }> = [];
  const notifier: Notifier = {
    newMessage(userId, msg, exceptDeviceDbId) {
      messages.push({ userId, msg, ...(exceptDeviceDbId ? { except: exceptDeviceDbId } : {}) });
    },
    status(_userId: string, _p: { messageId: string; clientId: string; status: DeliveryStatus; by: string }) {},
    typing() {},
    groupChanged(userId, p) {
      groupEvents.push({ userId, ...p });
    },
    sessionRevoked() {},
  };
  return { notifier, messages, groupEvents };
}

async function setupEnv() {
  const clock = makeClock();
  const users = new MemoryUserStore();
  const devices = new MemoryDeviceStore();
  const groups = new MemoryGroupStore();
  const messages = new MemoryMessageStore();
  const { notifier, messages: pushedMsgs, groupEvents } = makeNotifier();

  const alice = await users.create({ email: 'alice@example.com', displayName: 'Alice' });
  const bob = await users.create({ email: 'bob@example.com', displayName: 'Bob' });
  const charlie = await users.create({ email: 'charlie@example.com', displayName: 'Charlie' });
  const dave = await users.create({ email: 'dave@example.com', displayName: 'Dave' });

  const aliceDev1 = await devices.create(alice.id, randomUUID(), await makeDevice('Alice1'), clock.now());
  const bobDev1 = await devices.create(bob.id, randomUUID(), await makeDevice('Bob1'), clock.now());
  const charlieDev1 = await devices.create(charlie.id, randomUUID(), await makeDevice('Charlie1'), clock.now());

  const gDeps = { groups, users, devices, messages, notifier, now: clock.now };
  const mDeps = { messages, devices, users, groups, notifier, retentionDays: 30, now: clock.now };

  return {
    clock,
    users,
    devices,
    groups,
    messages,
    notifier,
    pushedMsgs,
    groupEvents,
    alice,
    bob,
    charlie,
    dave,
    aliceDev1,
    bobDev1,
    charlieDev1,
    gDeps,
    mDeps,
  };
}

function makeWireGroupPayload(epoch: number, chainIndex = 0) {
  return {
    senderKeyEpoch: epoch,
    chainIndex,
    nonce: Buffer.alloc(24, 1).toString('base64'),
    ciphertext: Buffer.from('opaque-group-ciphertext').toString('base64'),
    signature: Buffer.alloc(64, 2).toString('base64'),
  };
}

describe('Phase 8b: Group server & sender-key fan-out', () => {
  it('creates group with owner + members, enforces role matrix & transfers ownership', async () => {
    const env = await setupEnv();
    const created = await createGroup(env.gDeps, env.alice.id, { memberIds: [env.bob.id, env.charlie.id] });
    expect(created.role).toBe('owner');
    expect(created.senderKeyEpoch).toBe(0);
    expect(created.memberCount).toBe(3);
    expect(env.groupEvents.filter((e) => e.change === 'created')).toHaveLength(3);

    // Plain member cannot add members or change roles
    await expect(
      addGroupMembers(env.gDeps, env.bob.id, created.id, { userIds: [env.dave.id] }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    await expect(
      changeGroupMemberRole(env.gDeps, env.bob.id, created.id, env.charlie.id, { role: 'admin' }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // Owner promotes Bob to admin; Bob can now add Dave
    const afterPromote = await changeGroupMemberRole(env.gDeps, env.alice.id, created.id, env.bob.id, { role: 'admin' });
    expect(afterPromote.members.find((m) => m.userId === env.bob.id)?.role).toBe('admin');

    const afterAdd = await addGroupMembers(env.gDeps, env.bob.id, created.id, { userIds: [env.dave.id] });
    expect(afterAdd.memberCount).toBe(4);
    expect(afterAdd.senderKeyEpoch).toBe(0); // adding does not bump epoch

    // Admin cannot remove another admin or owner, but can remove plain member Dave
    await changeGroupMemberRole(env.gDeps, env.alice.id, created.id, env.charlie.id, { role: 'admin' });
    await expect(
      removeOrLeaveGroup(env.gDeps, env.bob.id, created.id, env.charlie.id),
    ).rejects.toMatchObject({ code: 'forbidden' });

    const afterRemove = await removeOrLeaveGroup(env.gDeps, env.bob.id, created.id, env.dave.id);
    expect(afterRemove.senderKeyEpoch).toBe(1);
    expect(afterRemove.memberCount).toBe(3);

    // Ownership transfer demotes old owner to admin
    const afterTransfer = await transferGroupOwnership(env.gDeps, env.alice.id, created.id, { userId: env.bob.id });
    expect(afterTransfer.role).toBe('admin');
    expect(afterTransfer.members.find((m) => m.userId === env.bob.id)?.role).toBe('owner');
  });

  it('promotes longest-serving admin when owner leaves and bumps epoch', async () => {
    const env = await setupEnv();
    const g = await createGroup(env.gDeps, env.alice.id, { memberIds: [env.bob.id, env.charlie.id] });
    await changeGroupMemberRole(env.gDeps, env.alice.id, g.id, env.charlie.id, { role: 'admin' });

    const res = await removeOrLeaveGroup(env.gDeps, env.alice.id, g.id, env.alice.id);
    expect(res.senderKeyEpoch).toBe(1);
    expect(res.memberCount).toBe(2);

    const charlieView = await getGroupSummary(env.gDeps, env.charlie.id, g.id);
    expect(charlieView.role).toBe('owner');
    await expect(getGroupSummary(env.gDeps, env.alice.id, g.id)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('fans out single ciphertext to active members, handles multi-device sender, idempotency, epoch check & blocks', async () => {
    const env = await setupEnv();
    const g = await createGroup(env.gDeps, env.alice.id, { memberIds: [env.bob.id, env.charlie.id] });
    const devs = await listGroupDevices(env.gDeps, env.alice.id, g.id);
    expect(devs).toHaveLength(3);

    // Charlie blocks Alice => Charlie is silently skipped during fan-out
    env.messages.block(env.charlie.id, env.alice.id);

    const clientId = randomUUID();
    const ctxAlice1 = { userId: env.alice.id, deviceDbId: env.aliceDev1.id };

    // Single-device sender: no own copy created (seq === 0), Bob gets 1 copy, Charlie skipped
    const r1 = await sendGroup(env.mDeps, ctxAlice1, {
      clientId,
      groupId: g.id,
      class: 'text',
      payload: makeWireGroupPayload(0, 0),
    });
    expect(r1.seq).toBe(0);

    const bobSync = await syncMessages(env.mDeps, { userId: env.bob.id, deviceDbId: env.bobDev1.id }, { afterSeq: 0 });
    expect(bobSync.messages).toHaveLength(1);
    expect(bobSync.messages[0]?.conversationId).toBe(groupConversationId(g.id));
    expect(bobSync.messages[0]?.kind).toBe('group');

    const charlieSync = await syncMessages(env.mDeps, { userId: env.charlie.id, deviceDbId: env.charlieDev1.id }, { afterSeq: 0 });
    expect(charlieSync.messages).toHaveLength(0);

    // Idempotent retry returns same messageId without duplicating inbox copy
    const r1Retry = await sendGroup(env.mDeps, ctxAlice1, {
      clientId,
      groupId: g.id,
      class: 'text',
      payload: makeWireGroupPayload(0, 0),
    });
    expect(r1Retry.messageId).toBe(r1.messageId);
    const bobSyncAfterRetry = await syncMessages(env.mDeps, { userId: env.bob.id, deviceDbId: env.bobDev1.id }, { afterSeq: 0 });
    expect(bobSyncAfterRetry.messages).toHaveLength(1);

    // Add second device for Alice => sender gets own copy with seq > 0
await env.devices.create(env.alice.id, randomUUID(), await makeDevice('Alice2'), env.clock.now());
const r2 = await sendGroup(env.mDeps, ctxAlice1, {
clientId: randomUUID(),
groupId: g.id,
class: 'text',
payload: makeWireGroupPayload(0, 1),
});
expect(r2.seq).toBeGreaterThan(0);
// Remove Bob => epoch bumps to 1; stale epoch 0 rejected with 409 epoch_changed; Bob cannot send anymore
await removeOrLeaveGroup(env.gDeps, env.alice.id, g.id, env.bob.id);
await expect(
sendGroup(env.mDeps, ctxAlice1, {
clientId: randomUUID(),
groupId: g.id,
class: 'text',
payload: makeWireGroupPayload(0, 2),
}),
).rejects.toThrowError(AppError);
await expect(
sendGroup(env.mDeps, ctxAlice1, {
clientId: randomUUID(),
groupId: g.id,
class: 'text',
payload: makeWireGroupPayload(0, 2),
}),
).rejects.toMatchObject({ status: 409, code: 'epoch_changed' });
await expect(
sendGroup(env.mDeps, { userId: env.bob.id, deviceDbId: env.bobDev1.id }, {
clientId: randomUUID(),
groupId: g.id,
class: 'text',
payload: makeWireGroupPayload(1, 0),
}),
).rejects.toMatchObject({ status: 403, code: 'forbidden' });
const myGroups = await listMyGroups(env.gDeps, env.alice.id);
expect(myGroups).toHaveLength(1);
expect(myGroups[0]?.senderKeyEpoch).toBe(1);
});
});
