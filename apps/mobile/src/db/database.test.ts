import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Run the real LocalDatabase SQL against node:sqlite through a tiny expo-sqlite look-alike.
vi.mock('expo-sqlite', () => {
  const wrap = (raw: DatabaseSync) => ({
    execAsync: async (sql: string) => {
      raw.exec(sql);
    },
    runAsync: async (sql: string, params: unknown[] = []) => {
      const r = raw.prepare(sql).run(...(params as never[]));
      return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) };
    },
    getAllAsync: async (sql: string, params: unknown[] = []) => raw.prepare(sql).all(...(params as never[])),
    getFirstAsync: async (sql: string, params: unknown[] = []) => raw.prepare(sql).get(...(params as never[])) ?? null,
    closeAsync: async () => raw.close(),
  });
  return {
    openDatabaseAsync: async () => wrap(new DatabaseSync(':memory:')),
    deleteDatabaseAsync: async () => undefined,
  };
});
vi.mock('../auth/sodium', () => ({ getSodium: async () => ({ randombytes_buf: (n: number) => new Uint8Array(n) }) }));

import { DELETED_TEXT, LocalDatabase, type MessageRow } from './database';

const kv = {
  store: new Map<string, string>([['pookie.db.key', 'ab'.repeat(32)]]),
  get: async (k: string) => kv.store.get(k) ?? null,
  set: async (k: string, v: string) => void kv.store.set(k, v),
  delete: async (k: string) => void kv.store.delete(k),
};

const ME = 'a'.repeat(24);
const PEER = 'b'.repeat(24);
const CONV = `${ME}:${PEER}`;

function msg(clientId: string, over: Partial<MessageRow> = {}): MessageRow {
  return {
    clientId,
    messageId: `mid-${clientId}`,
    seq: 1,
    conversationId: CONV,
    senderId: PEER,
    senderDeviceId: 'dev',
    text: 'hello',
    kind: 'text',
    payloadJson: JSON.stringify({ v: 1, type: 'text', text: 'hello' }),
    status: 'sent',
    createdAt: '2026-01-01T00:00:00.000Z',
    isMine: 0,
    ...over,
  };
}

let db: LocalDatabase;
beforeEach(async () => {
  db = new LocalDatabase(kv as never);
  await db.open();
  await db.upsertConversation({ id: CONV, peerUserId: PEER, peerName: 'Bob' });
});

describe('LocalDatabase Phase 7', () => {
  it('upsertConversation keeps the disappearing timer', async () => {
    await db.setConversationTimer(CONV, 86_400, '2026-01-01T00:00:00.000Z');
    await db.upsertConversation({ id: CONV, peerUserId: PEER, peerName: 'Bob', lastMessageText: 'x' });
    const c = await db.getConversation(CONV);
    expect(c?.disappearSeconds).toBe(86_400);
    expect(c?.timerUpdatedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('timer changes are last-writer-wins', async () => {
    expect(await db.setConversationTimer(CONV, 604_800, '2026-01-02T00:00:00.000Z')).toBe(true);
    expect(await db.setConversationTimer(CONV, 0, '2026-01-01T00:00:00.000Z')).toBe(false);
    expect((await db.getConversation(CONV))?.disappearSeconds).toBe(604_800);
  });

  it('reactions: one per reactor, newest wins, null removes, stale ones are ignored', async () => {
    await db.upsertIncomingMessage(msg('m1'));
    expect(await db.setReaction('m1', PEER, '\u{1F44D}', '2026-01-01T00:00:01.000Z')).toBe(true);
    expect(await db.setReaction('m1', PEER, '❤️', '2026-01-01T00:00:02.000Z')).toBe(true);
    expect(await db.setReaction('m1', PEER, '\u{1F602}', '2026-01-01T00:00:01.500Z')).toBe(false); // stale
    expect(await db.setReaction('m1', ME, '\u{1F44D}', '2026-01-01T00:00:03.000Z')).toBe(true);
    expect((await db.listReactions(CONV)).map((r) => [r.senderId, r.emoji])).toEqual([
      [PEER, '❤️'],
      [ME, '\u{1F44D}'],
    ]);
    await db.setReaction('m1', PEER, null, '2026-01-01T00:00:04.000Z');
    expect((await db.listReactions(CONV)).map((r) => r.senderId)).toEqual([ME]);
    // a removal that arrives late must not resurrect the old reaction
    expect(await db.setReaction('m1', PEER, '\u{1F64F}', '2026-01-01T00:00:03.500Z')).toBe(false);
  });

  it('edit replaces text and payload, keeps reply/forward fields, and only touches text rows', async () => {
    const payloadJson = JSON.stringify({ v: 1, type: 'text', text: 'hello', replyTo: { ref: 'abcdefgh', senderId: ME, preview: 'q' } });
    await db.upsertIncomingMessage(msg('m1', { payloadJson }));
    expect(await db.applyEdit('m1', 'hello world', '2026-01-01T00:01:00.000Z')).toBe(true);
    const row = await db.getMessage('m1');
    expect(row?.text).toBe('hello world');
    expect(row?.editedAt).toBe('2026-01-01T00:01:00.000Z');
    expect(JSON.parse(row?.payloadJson ?? '{}')).toMatchObject({ text: 'hello world', replyTo: { ref: 'abcdefgh' } });

    await db.upsertIncomingMessage(msg('m2', { kind: 'media', payloadJson: '{}' }));
    expect(await db.applyEdit('m2', 'nope', '2026-01-01T00:01:00.000Z')).toBe(false);
    expect(await db.applyEdit('missing', 'nope', '2026-01-01T00:01:00.000Z')).toBe(false);
  });

  it('delete for everyone leaves a tombstone, drops content, reactions and star', async () => {
    await db.upsertIncomingMessage(msg('m1'));
    await db.setStarred('m1', true);
    await db.setReaction('m1', ME, '\u{1F44D}', '2026-01-01T00:00:01.000Z');
    await db.applyDelete('m1', '2026-01-01T00:02:00.000Z');
    const row = await db.getMessage('m1');
    expect(row).toMatchObject({ kind: 'deleted', text: DELETED_TEXT, payloadJson: null, starred: 0 });
    expect(row?.deletedAt).toBe('2026-01-01T00:02:00.000Z');
    expect(await db.listReactions(CONV)).toHaveLength(0);
    expect(await db.listMessages(CONV)).toHaveLength(1); // the tombstone stays visible
    expect(await db.listStarred()).toHaveLength(0);
  });

  it('delete for me hides and scrubs the row, and a re-synced copy cannot bring it back', async () => {
    await db.upsertIncomingMessage(msg('m1'));
    await db.hideMessage('m1');
    expect(await db.listMessages(CONV)).toHaveLength(0);
    expect((await db.getMessage('m1'))?.text).toBe('');
    const inserted = await db.upsertIncomingMessage(msg('m1')); // sync overlap
    expect(inserted).toBe(false);
    expect(await db.listMessages(CONV)).toHaveLength(0);
  });

  it('stars are local, listed newest first with the chat name, and unstar works', async () => {
    await db.upsertIncomingMessage(msg('m1', { createdAt: '2026-01-01T00:00:00.000Z' }));
    await db.upsertIncomingMessage(msg('m2', { createdAt: '2026-01-02T00:00:00.000Z', seq: 2 }));
    await db.setStarred('m1', true);
    await db.setStarred('m2', true);
    expect((await db.listStarred()).map((r) => [r.clientId, r.peerName])).toEqual([['m2', 'Bob'], ['m1', 'Bob']]);
    await db.setStarred('m2', false);
    expect((await db.listStarred()).map((r) => r.clientId)).toEqual(['m1']);
  });

  it('purgeExpired hides only expired rows and reports media payloads and chats', async () => {
    const media = JSON.stringify({ v: 1, type: 'media', mediaId: 'mm', name: 'a.jpg' });
    await db.upsertIncomingMessage(msg('old', { expiresAt: '2026-01-01T00:00:10.000Z' }));
    await db.upsertIncomingMessage(msg('oldmedia', { kind: 'media', payloadJson: media, expiresAt: '2026-01-01T00:00:10.000Z', seq: 2 }));
    await db.upsertIncomingMessage(msg('later', { expiresAt: '2999-01-05T00:00:00.000Z', seq: 3 }));
    await db.upsertIncomingMessage(msg('forever', { seq: 4 }));
    const res = await db.purgeExpired('2026-01-02T00:00:00.000Z');
    expect(res.conversationIds).toEqual([CONV]);
    expect(res.mediaPayloads).toEqual([media]);
    expect((await db.listMessages(CONV)).map((m) => m.clientId).sort()).toEqual(['forever', 'later']);
    expect((await db.getMessage('oldmedia'))?.payloadJson).toBeNull();
  });

  it('never lists a message whose timer already ran out, even before the purge tick', async () => {
    await db.upsertIncomingMessage(msg('gone', { expiresAt: '2000-01-01T00:00:00.000Z' }));
    await db.upsertIncomingMessage(msg('kept', { expiresAt: '2999-01-01T00:00:00.000Z', seq: 2 }));
    expect((await db.listMessages(CONV)).map((m) => m.clientId)).toEqual(['kept']);
  });

  it('the preview shows the newest visible message and ignores system notices', async () => {
    await db.upsertIncomingMessage(msg('m1', { text: 'first', createdAt: '2026-01-01T00:00:00.000Z' }));
    await db.upsertIncomingMessage(msg('m2', { text: 'second', createdAt: '2026-01-02T00:00:00.000Z', seq: 2 }));
    await db.insertSystemMessage(CONV, 'You set disappearing messages to 24 hours', '2026-01-03T00:00:00.000Z', 'sys-1');
    await db.refreshConversationPreview(CONV);
    expect((await db.getConversation(CONV))?.lastMessageText).toBe('second');
    await db.hideMessage('m2');
    await db.refreshConversationPreview(CONV);
    expect((await db.getConversation(CONV))?.lastMessageText).toBe('first');
  });

  it('system notices are idempotent and are never put in the outbox', async () => {
    await db.insertSystemMessage(CONV, 'x', '2026-01-03T00:00:00.000Z', 'sys-1');
    await db.insertSystemMessage(CONV, 'x', '2026-01-03T00:00:00.000Z', 'sys-1');
    expect((await db.listMessages(CONV)).filter((m) => m.kind === 'system')).toHaveLength(1);
    expect(await db.listPendingOutbox()).toHaveLength(0);
  });

  it('pending controls are kept until their target arrives, then taken exactly once', async () => {
    await db.addPendingControl({ clientId: 'c1', target: 'm9', conversationId: CONV, senderId: PEER, payloadJson: '{}', createdAt: '2026-01-01T00:00:02.000Z' });
    await db.addPendingControl({ clientId: 'c0', target: 'm9', conversationId: CONV, senderId: PEER, payloadJson: '{}', createdAt: '2026-01-01T00:00:01.000Z' });
    expect((await db.takePendingControls('m9')).map((c) => c.clientId)).toEqual(['c0', 'c1']);
    expect(await db.takePendingControls('m9')).toEqual([]);
  });

  it('control outbox keeps order, counts attempts and removes', async () => {
    await db.enqueueControl({ clientId: 'k2', conversationId: CONV, payloadJson: '{}', createdAt: '2026-01-01T00:00:02.000Z' });
    await db.enqueueControl({ clientId: 'k1', conversationId: CONV, payloadJson: '{}', createdAt: '2026-01-01T00:00:01.000Z' });
    await db.bumpControlAttempts('k1');
    const list = await db.listControlOutbox();
    expect(list.map((c) => [c.clientId, c.attempts])).toEqual([['k1', 1], ['k2', 0]]);
    await db.removeControl('k1');
    expect((await db.listControlOutbox()).map((c) => c.clientId)).toEqual(['k2']);
  });

  it('a hidden or deleted outgoing message is not retried from the outbox', async () => {
    await db.insertOptimisticMessage({ ...msg('mine', { isMine: 1, status: 'failed' }) });
    expect(await db.listPendingOutbox()).toHaveLength(1);
    await db.hideMessage('mine');
    expect(await db.listPendingOutbox()).toHaveLength(0);
  });
  it('stores groups, sender/receiver chains, parked messages, and clears stale epochs', async () => {
    const db = new LocalDatabase(kv);
    await db.upsertGroup({ id: 'g1', name: 'Crew', role: 'owner', senderKeyEpoch: 0, memberCount: 2 });
    await db.replaceGroupMembers('g1', [{ groupId: 'g1', userId: 'u1', role: 'owner', joinedAt: '2026-01-01T00:00:00Z' }, { groupId: 'g1', userId: 'u2', role: 'member', joinedAt: '2026-01-01T00:00:00Z' }]);
    expect((await db.getGroup('g1'))?.name).toBe('Crew');
    expect(await db.getGroupMemberRole('g1', 'u1')).toBe('owner');
    await db.saveGroupSendChain({ groupId: 'g1', epoch: 0, chainIndex: 2, chainKeyB64: 'A'.repeat(43) + '=' });
    expect((await db.getGroupSendChain('g1'))?.chainIndex).toBe(2);
    await db.saveGroupRecvChain({ groupId: 'g1', senderDeviceId: 'dev-u2', epoch: 0, nextIndex: 0, chainKeyB64: 'B'.repeat(43) + '=', skippedJson: '{}' });
    expect((await db.getGroupRecvChain('g1', 'dev-u2', 0))?.nextIndex).toBe(0);
    await db.parkGroupMessage({ clientId: 'parked-1', messageId: 'm-1', seq: 10, groupId: 'g1', senderId: 'u2', senderDeviceId: 'dev-u2', msgClass: 'text', payloadJson: '{}', createdAt: '2026-01-01T00:01:00Z', expiresAt: null });
    expect(await db.takeParkedGroupMessages('g1', 'dev-u2')).toHaveLength(1);
    expect(await db.takeParkedGroupMessages('g1', 'dev-u2')).toHaveLength(0);
    await db.deleteStaleGroupChains('g1', 1);
    expect(await db.getGroupSendChain('g1')).toBeNull();
    expect(await db.getGroupRecvChain('g1', 'dev-u2', 0)).toBeNull();
  });
});
