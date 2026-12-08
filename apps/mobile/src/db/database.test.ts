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

import { DELETED_TEXT, LocalDatabase, searchTokens, type MessageRow } from './database';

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

  describe('poll votes (docs/PROTOCOL.md section 23)', () => {
    const poll = JSON.stringify({ v: 1, type: 'poll', question: 'Lunch?', options: ['Pizza', 'Sushi', 'Salad'], multi: true });
    const addPoll = (id = 'p1') => db.upsertIncomingMessage(msg(id, { kind: 'poll', text: 'Lunch?', payloadJson: poll }));

    it('one vote per voter, newest wins, choices stored sorted and unique', async () => {
      await addPoll();
      expect(await db.setPollVote('p1', PEER, [2, 0, 2], '2026-01-01T00:00:01.000Z')).toBe(true);
      expect(await db.setPollVote('p1', PEER, [1], '2026-01-01T00:00:00.500Z')).toBe(false); // stale
      expect(await db.setPollVote('p1', ME, [1], '2026-01-01T00:00:02.000Z')).toBe(true);
      expect((await db.listPollVotes(CONV)).map((v) => [v.voterId, v.choices])).toEqual([
        [PEER, [0, 2]],
        [ME, [1]],
      ]);
      expect(await db.setPollVote('p1', PEER, [1], '2026-01-01T00:00:03.000Z')).toBe(true);
      expect((await db.listPollVotes(CONV)).find((v) => v.voterId === PEER)?.choices).toEqual([1]);
    });

    it('a withdrawal is hidden from the list but blocks a late older vote', async () => {
      await addPoll();
      await db.setPollVote('p1', PEER, [0], '2026-01-01T00:00:01.000Z');
      await db.setPollVote('p1', PEER, [], '2026-01-01T00:00:03.000Z');
      expect(await db.listPollVotes(CONV)).toHaveLength(0);
      expect(await db.getPollVoteTs('p1', PEER)).toBe('2026-01-01T00:00:03.000Z');
      expect(await db.setPollVote('p1', PEER, [2], '2026-01-01T00:00:02.000Z')).toBe(false);
      expect(await db.listPollVotes(CONV)).toHaveLength(0);
    });

    it('only lists votes of polls in the asked chat', async () => {
      await addPoll();
      await db.upsertIncomingMessage(msg('p2', { kind: 'poll', text: 'x', payloadJson: poll, conversationId: 'other-conv' }));
      await db.setPollVote('p1', PEER, [0], '2026-01-01T00:00:01.000Z');
      await db.setPollVote('p2', PEER, [1], '2026-01-01T00:00:01.000Z');
      expect((await db.listPollVotes(CONV)).map((v) => v.target)).toEqual(['p1']);
    });

    it('delete for everyone, delete for me and expiry remove the votes', async () => {
      for (const id of ['p1', 'p2', 'p3']) {
        await addPoll(id);
        await db.setPollVote(id, PEER, [0], '2026-01-01T00:00:01.000Z');
      }
      await db.applyDelete('p1', '2026-01-01T00:02:00.000Z');
      await db.hideMessage('p2');
      expect(await db.listPollVotes(CONV)).toHaveLength(1);
      expect(await db.getPollVoteTs('p1', PEER)).toBeNull();
      expect(await db.getPollVoteTs('p2', PEER)).toBeNull();
      await db.upsertIncomingMessage(msg('p4', { kind: 'poll', text: 'e', payloadJson: poll, expiresAt: '2026-01-01T00:05:00.000Z' }));
      await db.setPollVote('p4', PEER, [1], '2026-01-01T00:00:01.000Z');
      await db.purgeExpired('2026-01-01T00:06:00.000Z');
      expect(await db.getPollVoteTs('p4', PEER)).toBeNull();
    });

    it('a poll is not part of local text search', async () => {
      await addPoll();
      expect(await db.searchMessages('Lunch')).toHaveLength(0);
    });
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

describe('LocalDatabase Phase 9 search', () => {
  const ids = (hits: Array<{ clientId: string }>) => hits.map((h) => h.clientId);

  it('uses the FTS5 index here, matches prefixes, ignores case and accents, newest first', async () => {
    expect(db.searchMode).toBe('fts');
    await db.upsertIncomingMessage(msg('m1', { text: 'Caf\u00e9 plans for Sunday', createdAt: '2026-01-01T00:00:01.000Z' }));
    await db.upsertIncomingMessage(msg('m2', { text: 'cafeteria is closed', createdAt: '2026-01-01T00:00:02.000Z' }));
    await db.upsertIncomingMessage(msg('m3', { text: 'nothing here', createdAt: '2026-01-01T00:00:03.000Z' }));
    expect(ids(await db.searchMessages('CAFE'))).toEqual(['m2', 'm1']);
    expect(ids(await db.searchMessages('plans sun'))).toEqual(['m1']); // every word must match
    expect(await db.searchMessages('zzz')).toEqual([]);
  });

  it('can be limited to one conversation', async () => {
    const other = `${ME}:${'c'.repeat(24)}`;
    await db.upsertIncomingMessage(msg('m1', { text: 'lunch tomorrow' }));
    await db.upsertIncomingMessage(msg('m2', { text: 'lunch today', conversationId: other }));
    expect(ids(await db.searchMessages('lunch')).sort()).toEqual(['m1', 'm2']);
    expect(ids(await db.searchMessages('lunch', CONV))).toEqual(['m1']);
  });

  it('never finds system, media, hidden, deleted or expired messages', async () => {
    await db.upsertIncomingMessage(msg('ok', { text: 'secret plan' }));
    await db.upsertIncomingMessage(msg('sys', { text: 'secret plan', kind: 'system' }));
    await db.upsertIncomingMessage(msg('med', { text: 'secret plan', kind: 'media' }));
    await db.upsertIncomingMessage(msg('hid', { text: 'secret plan' }));
    await db.upsertIncomingMessage(msg('del', { text: 'secret plan' }));
    await db.upsertIncomingMessage(msg('exp', { text: 'secret plan', expiresAt: '2000-01-01T00:00:00.000Z' }));
    await db.hideMessage('hid');
    await db.applyDelete('del', '2026-01-01T00:02:00.000Z');
    expect(ids(await db.searchMessages('secret'))).toEqual(['ok']);
    // the purge hides the expired row; still not found afterwards
    await db.purgeExpired(new Date().toISOString());
    expect(ids(await db.searchMessages('secret'))).toEqual(['ok']);
  });

  it('stays in sync on edit, delete for everyone and delete for me', async () => {
    await db.upsertIncomingMessage(msg('m1', { text: 'hello world' }));
    expect(ids(await db.searchMessages('world'))).toEqual(['m1']);
    await db.applyEdit('m1', 'hello planet', '2026-01-01T00:01:00.000Z');
    expect(await db.searchMessages('world')).toEqual([]);
    expect(ids(await db.searchMessages('planet'))).toEqual(['m1']);
    await db.applyDelete('m1', '2026-01-01T00:02:00.000Z');
    expect(await db.searchMessages('planet')).toEqual([]);
    expect(await db.searchMessages('deleted')).toEqual([]); // the tombstone text is not searchable

    await db.upsertIncomingMessage(msg('m2', { text: 'remove me' }));
    expect(ids(await db.searchMessages('remove'))).toEqual(['m2']);
    await db.hideMessage('m2');
    expect(await db.searchMessages('remove')).toEqual([]);
    // a re-synced copy cannot bring it back into the index
    await db.upsertIncomingMessage(msg('m2', { text: 'remove me' }));
    expect(await db.searchMessages('remove')).toEqual([]);
  });

  it('survives hostile queries and returns nothing for empty input', async () => {
    await db.upsertIncomingMessage(msg('m1', { text: 'or and near hello' }));
    for (const q of ['"', '* OR *', 'NEAR(', 'a" OR "b', '(((', 'text:', '-', '   ', '']) {
      await expect(db.searchMessages(q)).resolves.toBeDefined();
    }
    expect(await db.searchMessages('   ')).toEqual([]);
    expect(ids(await db.searchMessages('OR'))).toEqual(['m1']); // operators are plain words
    expect(searchTokens('a"b* c-d')).toEqual(['a', 'b', 'c', 'd']);
    expect(searchTokens('1 2 3 4 5 6 7 8 9 10')).toHaveLength(8);
  });

  it('the LIKE fallback applies the same visibility rules', async () => {
    await db.upsertIncomingMessage(msg('ok', { text: 'Pizza night' }));
    await db.upsertIncomingMessage(msg('sys', { text: 'pizza notice', kind: 'system' }));
    await db.upsertIncomingMessage(msg('hid', { text: 'pizza hidden' }));
    await db.upsertIncomingMessage(msg('exp', { text: 'pizza old', expiresAt: '2000-01-01T00:00:00.000Z' }));
    await db.hideMessage('hid');
    (db as unknown as { ftsReady: boolean }).ftsReady = false;
    expect(db.searchMode).toBe('like');
    expect(ids(await db.searchMessages('pizza'))).toEqual(['ok']);
    expect(ids(await db.searchMessages('piz nig', CONV))).toEqual(['ok']);
  });

  it('rebuildSearchIndex restores the index from the messages table', async () => {
    await db.upsertIncomingMessage(msg('m1', { text: 'alpha beta' }));
    await db.upsertIncomingMessage(msg('m2', { text: 'alpha gone' }));
    await db.hideMessage('m2');
    const raw = await db.open();
    await raw.execAsync('DELETE FROM messages_fts');
    expect(await db.searchMessages('alpha')).toEqual([]);
    await db.rebuildSearchIndex();
    expect(ids(await db.searchMessages('alpha'))).toEqual(['m1']);
  });

  it('listMessagesFrom returns a contiguous visible range up to the newest', async () => {
    await db.upsertIncomingMessage(msg('a', { text: 'one', createdAt: '2026-01-01T00:00:01.000Z', seq: 1 }));
    await db.upsertIncomingMessage(msg('b', { text: 'two', createdAt: '2026-01-01T00:00:02.000Z', seq: 2 }));
    await db.upsertIncomingMessage(msg('c', { text: 'three', createdAt: '2026-01-01T00:00:03.000Z', seq: 3 }));
    await db.upsertIncomingMessage(msg('d', { text: 'four', createdAt: '2026-01-01T00:00:04.000Z', seq: 4 }));
    await db.hideMessage('c');
    expect((await db.listMessagesFrom(CONV, '2026-01-01T00:00:02.000Z')).map((m) => m.clientId)).toEqual(['b', 'd']);
    expect(await db.listMessagesFrom(`${ME}:${'z'.repeat(24)}`, '2026-01-01T00:00:00.000Z')).toEqual([]);
  });
});

describe('LocalDatabase Phase 10 peer keys', () => {
  const T1 = '2026-01-01T00:00:00.000Z';
  const T2 = '2026-01-02T00:00:00.000Z';

  it('first sight is stored silently, the same set changes nothing', async () => {
    expect(await db.observePeerKeys(PEER, ['k1', 'k2'], T1)).toBe('new');
    expect(await db.observePeerKeys(PEER, ['k1', 'k2'], T2)).toBe('same');
    const row = await db.getPeerKeys(PEER);
    expect(row?.firstSeenAt).toBe(T1);
    expect(row?.changedAt).toBeNull();
    expect(row?.acknowledged).toBe(1);
  });

  it('a different set is flagged until acknowledged, and an empty list is ignored', async () => {
    await db.observePeerKeys(PEER, ['k1'], T1);
    expect(await db.observePeerKeys(PEER, [], T2)).toBe('same');
    expect((await db.getPeerKeys(PEER))?.keySetJson).toBe(JSON.stringify(['k1']));
    expect(await db.observePeerKeys(PEER, ['k1', 'k2'], T2)).toBe('changed');
    const changed = await db.getPeerKeys(PEER);
    expect(changed?.changedAt).toBe(T2);
    expect(changed?.acknowledged).toBe(0);
    await db.acknowledgePeerKeyChange(PEER);
    expect((await db.getPeerKeys(PEER))?.acknowledged).toBe(1);
  });

  it('verification keeps the confirmed number, survives a change as stale data, and can be removed', async () => {
    expect(await db.setPeerVerified(PEER, '1'.repeat(60), T1)).toBe(false); // unknown peer
    await db.observePeerKeys(PEER, ['k1'], T1);
    expect(await db.setPeerVerified(PEER, '1'.repeat(60), T1)).toBe(true);
    expect((await db.getPeerKeys(PEER))?.verifiedNumber).toBe('1'.repeat(60));
    await db.observePeerKeys(PEER, ['k9'], T2);
    const row = await db.getPeerKeys(PEER);
    expect(row?.verifiedNumber).toBe('1'.repeat(60)); // the screen compares it with the NEW number and shows "not verified"
    expect(row?.acknowledged).toBe(0);
    expect(await db.setPeerVerified(PEER, null, T2)).toBe(true);
    expect((await db.getPeerKeys(PEER))?.verifiedNumber).toBeNull();
  });
});


describe('LocalDatabase Phase 10b blocked ids', () => {
  it('starts empty, stores a de-duplicated list and survives a bad value', async () => {
    expect(await db.getBlockedIds()).toEqual([]);
    await db.setBlockedIds([PEER, PEER, 'c'.repeat(24)]);
    expect(await db.getBlockedIds()).toEqual([PEER, 'c'.repeat(24)]);
    await db.setBlockedIds([]);
    expect(await db.getBlockedIds()).toEqual([]);
  });
});


describe('LocalDatabase Phase 11b scheduled messages', () => {
  const GROUP_CONV = 'g:' + 'd'.repeat(24);
  const sched = (clientId: string, over: Partial<{ conversationId: string; kind: 'direct' | 'group'; scheduledFor: string }> = {}) => ({
    clientId,
    conversationId: over.conversationId ?? CONV,
    kind: over.kind ?? ('direct' as const),
    payloadJson: JSON.stringify({ v: 1, type: 'text', text: 'later ' + clientId }),
    scheduledFor: over.scheduledFor ?? '2026-12-10T10:00:00.000Z',
    createdAt: '2026-12-08T10:00:00.000Z',
  });

  it('stores a pending row with its plaintext and reads it back', async () => {
    await db.insertScheduled(sched('s-1'));
    const row = await db.getScheduled('s-1');
    expect(row).toMatchObject({ clientId: 's-1', conversationId: CONV, kind: 'direct', status: 'pending', failureReason: null });
    expect(JSON.parse(row!.payloadJson).text).toBe('later s-1');
    expect(await db.getScheduled('missing')).toBeNull();
  });

  it('lists soonest first, for all chats or one chat', async () => {
    await db.insertScheduled(sched('late', { scheduledFor: '2026-12-20T10:00:00.000Z' }));
    await db.insertScheduled(sched('soon', { scheduledFor: '2026-12-09T10:00:00.000Z' }));
    await db.insertScheduled(sched('grp', { conversationId: GROUP_CONV, kind: 'group', scheduledFor: '2026-12-10T10:00:00.000Z' }));
    expect((await db.listScheduled()).map((r) => r.clientId)).toEqual(['soon', 'grp', 'late']);
    expect((await db.listScheduled(CONV)).map((r) => r.clientId)).toEqual(['soon', 'late']);
    expect((await db.listScheduled(GROUP_CONV)).map((r) => r.clientId)).toEqual(['grp']);
  });

  it('marks a row failed, and a reschedule makes it pending again with the new time', async () => {
    await db.insertScheduled(sched('s-2'));
    await db.markScheduledFailed('s-2', 'epoch_changed');
    expect(await db.getScheduled('s-2')).toMatchObject({ status: 'failed', failureReason: 'epoch_changed' });
    await db.updateScheduled('s-2', { scheduledFor: '2026-12-11T09:00:00.000Z' });
    expect(await db.getScheduled('s-2')).toMatchObject({
      status: 'pending',
      failureReason: null,
      scheduledFor: '2026-12-11T09:00:00.000Z',
    });
  });

  it('updating an unknown row does nothing, and a payload-only update keeps the time', async () => {
    await db.updateScheduled('nope', { scheduledFor: '2026-12-11T09:00:00.000Z' });
    expect(await db.getScheduled('nope')).toBeNull();
    await db.insertScheduled(sched('s-3'));
    await db.updateScheduled('s-3', { payloadJson: JSON.stringify({ v: 1, type: 'text', text: 'changed' }) });
    const row = await db.getScheduled('s-3');
    expect(JSON.parse(row!.payloadJson).text).toBe('changed');
    expect(row!.scheduledFor).toBe('2026-12-10T10:00:00.000Z');
  });

  it('deletes a row', async () => {
    await db.insertScheduled(sched('s-4'));
    await db.deleteScheduled('s-4');
    expect(await db.getScheduled('s-4')).toBeNull();
  });

  it('a sent scheduled message is inserted once even when the outcome arrives twice', async () => {
    const base = {
      clientId: 's-5',
      conversationId: CONV,
      senderId: ME,
      senderDeviceId: 'dev',
      text: 'later',
      kind: 'text',
      payloadJson: JSON.stringify({ v: 1, type: 'text', text: 'later' }),
      status: 'sent' as const,
      createdAt: '2026-12-10T10:00:00.000Z',
      isMine: 1,
    };
    await db.insertOptimisticMessage(base);
    await db.insertOptimisticMessage(base);
    const rows = (await db.listMessages(CONV)).filter((m) => m.clientId === 's-5');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'sent', isMine: 1, messageId: null });
  });

  it('leaving a group removes its scheduled rows only', async () => {
    await db.insertScheduled(sched('keep'));
    await db.insertScheduled(sched('gone', { conversationId: GROUP_CONV, kind: 'group' }));
    await db.removeGroupLocally('d'.repeat(24));
    expect((await db.listScheduled()).map((r) => r.clientId)).toEqual(['keep']);
  });
});

describe('LocalDatabase Phase 11c stickers and GIFs', () => {
  const sticker = (id: string, over: Partial<{ kind: 'sticker' | 'gif'; createdAt: string }> = {}) => ({
    id,
    kind: over.kind ?? ('sticker' as const),
    fileName: `${id}.png`,
    mime: over.kind === 'gif' ? 'image/gif' : 'image/png',
    width: 256,
    height: 256,
    size: 2000,
    createdAt: over.createdAt ?? '2026-12-01T00:00:00.000Z',
  });

  it('stores and lists items, newest first, one library at a time', async () => {
    await db.insertSavedSticker(sticker('a', { createdAt: '2026-12-01T00:00:00.000Z' }));
    await db.insertSavedSticker(sticker('b', { kind: 'gif', createdAt: '2026-12-02T00:00:00.000Z' }));
    await db.insertSavedSticker(sticker('c', { createdAt: '2026-12-03T00:00:00.000Z' }));
    expect((await db.listSavedStickers()).map((r) => r.id)).toEqual(['c', 'b', 'a']);
    expect((await db.listSavedStickers('sticker')).map((r) => r.id)).toEqual(['c', 'a']);
    expect((await db.listSavedStickers('gif')).map((r) => r.id)).toEqual(['b']);
    expect(await db.getSavedSticker('b')).toMatchObject({ kind: 'gif', fileName: 'b.png', width: 256 });
    expect(await db.getSavedSticker('nope')).toBeNull();
  });

  it('refuses the 201st item', async () => {
    for (let i = 0; i < 200; i++) await db.insertSavedSticker(sticker(`s${i}`));
    expect(await db.countSavedStickers()).toBe(200);
    await expect(db.insertSavedSticker(sticker('extra'))).rejects.toThrow('sticker_limit');
    expect(await db.countSavedStickers()).toBe(200);
  });

  it('delete returns the row (for its file) and drops it from Recents', async () => {
    await db.insertSavedSticker(sticker('a'));
    await db.pushRecentSticker('s:a');
    await db.pushRecentSticker('b:smile');
    const gone = await db.deleteSavedSticker('a');
    expect(gone?.fileName).toBe('a.png');
    expect(await db.getRecentStickerRefs()).toEqual(['b:smile']);
    expect(await db.deleteSavedSticker('a')).toBeNull();
  });

  it('keeps Recents newest first without duplicates, at most 30', async () => {
    expect(await db.getRecentStickerRefs()).toEqual([]);
    await db.pushRecentSticker('b:a');
    await db.pushRecentSticker('b:b');
    await db.pushRecentSticker('b:a');
    expect(await db.getRecentStickerRefs()).toEqual(['b:a', 'b:b']);
    for (let i = 0; i < 40; i++) await db.pushRecentSticker(`s:x${i}`);
    const recents = await db.getRecentStickerRefs();
    expect(recents).toHaveLength(30);
    expect(recents[0]).toBe('s:x39');
  });
});
