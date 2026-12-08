import * as SQLite from 'expo-sqlite';
import type { DeliveryStatus } from '@pookie/shared';
import { getSodium } from '../auth/sodium';
import type { KeyValueStore } from '../lib/kvStore';
import { parseRecents, pushRecent, SAVED_LIMIT } from '../chat/stickerRules';

export interface ConversationRow {
  id: string;
  peerUserId: string;
  peerName: string;
  peerEmail: string;
  lastMessageText: string | null;
  lastMessageAt: string | null;
  unreadCount: number;
  pinnedAt: string | null;
  archived: number;
  muted: number;
  /** disappearing-message timer for NEW messages, seconds (0 = off) */
  disappearSeconds: number;
  /** server time of the last timer change applied (last-writer-wins) */
  timerUpdatedAt: string | null;
  isGroup?: number;
}

export interface MessageRow {
  clientId: string;
  messageId: string | null;
  seq: number;
  conversationId: string;
  senderId: string;
  senderDeviceId: string;
  text: string;
  kind?: string;
  payloadJson?: string | null;
  status: DeliveryStatus | 'sending' | 'failed';
  createdAt: string;
  isMine: number;
  editedAt?: string | null;
  deletedAt?: string | null;
  starred?: number;
  /** local auto-purge time (ISO) or null */
  expiresAt?: string | null;
  /** removed locally ("delete for me" / expired): content scrubbed, row kept so sync overlap cannot resurrect it */
  hidden?: number;
}

export interface ReactionRow {
  target: string;
  senderId: string;
  emoji: string | null;
  ts: string;
}

/** One voter's current choices on one poll (docs/PROTOCOL.md section 23). */
export interface PollVoteRow {
  target: string;
  voterId: string;
  /** option indexes, sorted, never empty (withdrawn votes are not returned) */
  choices: number[];
  ts: string;
}

export interface StarredRow extends MessageRow {
  peerName: string;
}

export interface ControlOutboxRow {
  clientId: string;
  conversationId: string;
  payloadJson: string;
  createdAt: string;
  attempts: number;
}


export interface GroupRow {
  id: string;
  name: string;
  description: string;
  infoVersion: number;
  role: 'owner' | 'admin' | 'member';
  senderKeyEpoch: number;
  memberCount: number;
}

export interface GroupMemberRow {
  groupId: string;
  userId: string;
  role: 'owner' | 'admin' | 'member';
  joinedAt: string;
}

export interface GroupSendChainRow {
  groupId: string;
  epoch: number;
  chainIndex: number;
  chainKeyB64: string;
}

export interface GroupRecvChainRow {
  groupId: string;
  senderDeviceId: string;
  epoch: number;
  nextIndex: number;
  chainKeyB64: string;
  skippedJson: string;
}

/**
 * A message the user scheduled (docs/PROTOCOL.md section 24.1). Holds the PLAINTEXT payload, because the server keeps only
 * ciphertext and returns none. Not part of `messages` until it is sent.
 */
export interface ScheduledRow {
  clientId: string;
  /** local conversation id: `<a>:<b>` for 1:1, `g:<groupId>` for a group */
  conversationId: string;
  kind: 'direct' | 'group';
  payloadJson: string;
  /** UTC ISO time of the release */
  scheduledFor: string;
  status: 'pending' | 'failed';
  failureReason: string | null;
  createdAt: string;
}

/**
 * One item of "My stickers / Saved GIFs" (docs/PROTOCOL.md section 25.2). Local only, never sent anywhere. The image file
 * lives in the app's own storage; the row keeps only its file NAME, because the folder path of an app can change.
 */
export interface SavedStickerRow {
  id: string;
  kind: 'sticker' | 'gif';
  fileName: string;
  mime: string;
  width: number;
  height: number;
  size: number;
  createdAt: string;
}

export interface ParkedGroupMessageRow {
  clientId: string;
  messageId: string;
  seq: number;
  groupId: string;
  senderId: string;
  senderDeviceId: string;
  msgClass: string;
  payloadJson: string;
  createdAt: string;
  expiresAt: string | null;
}

/** What the app last saw of a peer's keys (Phase 10). `verifiedNumber` is the 60-digit number the user confirmed. */
export interface PeerKeysRow {
  userId: string;
  /** JSON array of the peer's sorted base64 identity keys */
  keySetJson: string;
  firstSeenAt: string;
  changedAt: string | null;
  /** 0 = a key change has not been acknowledged yet (banner shown) */
  acknowledged: number;
  verifiedNumber: string | null;
  verifiedAt: string | null;
}

/** One local search result (Phase 9). */
export interface SearchHit {
  clientId: string;
  conversationId: string;
  senderId: string;
  isMine: number;
  text: string;
  createdAt: string;
  seq: number;
}

/**
 * Turns what the user typed into a safe FTS5 query: letters/digits only, every word a quoted prefix term, all ANDed.
 * Raw user input never reaches MATCH. Returns the words (empty = nothing to search).
 */
export function searchTokens(raw: string): string[] {
  return raw
    .normalize('NFKC')
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((t) => t.length > 0)
    .slice(0, 8);
}

export const DELETED_TEXT = 'This message was deleted';

const DB_KEY_STORE = 'pookie.db.key';

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export class LocalDatabase {
  private db: SQLite.SQLiteDatabase | null = null;
  private initPromise: Promise<SQLite.SQLiteDatabase> | null = null;
  private ftsReady = false;

  constructor(private readonly kv: KeyValueStore) {}

  async open(): Promise<SQLite.SQLiteDatabase> {
    if (this.db) return this.db;
    if (!this.initPromise) {
      this.initPromise = this.init().finally(() => {
        this.initPromise = null;
      });
    }
    return this.initPromise;
  }

  private async init(): Promise<SQLite.SQLiteDatabase> {
    let hexKey = await this.kv.get(DB_KEY_STORE);
    if (!hexKey) {
      const sodium = await getSodium();
      const raw = sodium.randombytes_buf(32);
      hexKey = bytesToHex(raw);
      await this.kv.set(DB_KEY_STORE, hexKey);
    }

    const db = await SQLite.openDatabaseAsync('pookie.db');
    await db.execAsync(`PRAGMA key = "x'${hexKey}'";`);
    await db.execAsync(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL DEFAULT 'Group',
        description TEXT NOT NULL DEFAULT '',
        infoVersion INTEGER NOT NULL DEFAULT 0,
        role TEXT NOT NULL DEFAULT 'member',
        senderKeyEpoch INTEGER NOT NULL DEFAULT 0,
        memberCount INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS group_members (
        groupId TEXT NOT NULL,
        userId TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        joinedAt TEXT NOT NULL,
        PRIMARY KEY (groupId, userId)
      );
      CREATE TABLE IF NOT EXISTS group_send_chains (
        groupId TEXT PRIMARY KEY NOT NULL,
        epoch INTEGER NOT NULL,
        chainIndex INTEGER NOT NULL,
        chainKeyB64 TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS group_recv_chains (
        groupId TEXT NOT NULL,
        senderDeviceId TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        nextIndex INTEGER NOT NULL,
        chainKeyB64 TEXT NOT NULL,
        skippedJson TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (groupId, senderDeviceId, epoch)
      );
      CREATE TABLE IF NOT EXISTS parked_group_messages (
        clientId TEXT PRIMARY KEY NOT NULL,
        messageId TEXT NOT NULL,
        seq INTEGER NOT NULL,
        groupId TEXT NOT NULL,
        senderId TEXT NOT NULL,
        senderDeviceId TEXT NOT NULL,
        msgClass TEXT NOT NULL,
        payloadJson TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        expiresAt TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_parked_group ON parked_group_messages (groupId, senderDeviceId);
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY NOT NULL,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY NOT NULL,
        peerUserId TEXT NOT NULL,
        peerName TEXT NOT NULL,
        peerEmail TEXT NOT NULL DEFAULT '',
        lastMessageText TEXT,
        lastMessageAt TEXT,
        unreadCount INTEGER NOT NULL DEFAULT 0,
        pinnedAt TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        muted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS messages (
        clientId TEXT PRIMARY KEY NOT NULL,
        messageId TEXT UNIQUE,
        seq INTEGER NOT NULL DEFAULT 0,
        conversationId TEXT NOT NULL,
        senderId TEXT NOT NULL,
        senderDeviceId TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        isMine INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'text',
        payloadJson TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_messages_conv_time ON messages(conversationId, createdAt ASC);
      CREATE TABLE IF NOT EXISTS reactions (
        target TEXT NOT NULL,
        senderId TEXT NOT NULL,
        emoji TEXT,
        ts TEXT NOT NULL,
        PRIMARY KEY (target, senderId)
      );
      CREATE TABLE IF NOT EXISTS pending_controls (
        clientId TEXT PRIMARY KEY NOT NULL,
        target TEXT NOT NULL,
        conversationId TEXT NOT NULL,
        senderId TEXT NOT NULL,
        payloadJson TEXT NOT NULL,
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_target ON pending_controls(target);
      CREATE TABLE IF NOT EXISTS poll_votes (
        target TEXT NOT NULL,
        voterId TEXT NOT NULL,
        choices TEXT NOT NULL,
        ts TEXT NOT NULL,
        PRIMARY KEY (target, voterId)
      );
      CREATE TABLE IF NOT EXISTS control_outbox (
        clientId TEXT PRIMARY KEY NOT NULL,
        conversationId TEXT NOT NULL,
        payloadJson TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      );
    `);

    await db.execAsync('ALTER TABLE conversations ADD COLUMN pinnedAt TEXT').catch(() => undefined);
    await db.execAsync('ALTER TABLE conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0').catch(() => undefined);
    await db.execAsync('ALTER TABLE conversations ADD COLUMN muted INTEGER NOT NULL DEFAULT 0').catch(() => undefined);
    await db.execAsync('ALTER TABLE conversations ADD COLUMN isGroup INTEGER NOT NULL DEFAULT 0').catch(() => undefined);
    await db.execAsync("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'").catch(() => undefined);
    await db.execAsync('ALTER TABLE messages ADD COLUMN payloadJson TEXT').catch(() => undefined);
    // Phase 7 migrations (each ALTER fails harmlessly when the column already exists)
    await db.execAsync('ALTER TABLE messages ADD COLUMN editedAt TEXT').catch(() => undefined);
    await db.execAsync('ALTER TABLE messages ADD COLUMN deletedAt TEXT').catch(() => undefined);
    await db.execAsync('ALTER TABLE messages ADD COLUMN starred INTEGER NOT NULL DEFAULT 0').catch(() => undefined);
    await db.execAsync('ALTER TABLE messages ADD COLUMN expiresAt TEXT').catch(() => undefined);
    await db.execAsync('ALTER TABLE messages ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0').catch(() => undefined);
    await db.execAsync('ALTER TABLE conversations ADD COLUMN disappearSeconds INTEGER NOT NULL DEFAULT 0').catch(() => undefined);
    await db.execAsync('ALTER TABLE conversations ADD COLUMN timerUpdatedAt TEXT').catch(() => undefined);
    await db.execAsync('CREATE INDEX IF NOT EXISTS idx_messages_expires ON messages(expiresAt)').catch(() => undefined);
    await db.execAsync('CREATE INDEX IF NOT EXISTS idx_messages_starred ON messages(starred)').catch(() => undefined);

    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS peer_keys (
        userId TEXT PRIMARY KEY NOT NULL,
        keySetJson TEXT NOT NULL,
        firstSeenAt TEXT NOT NULL,
        changedAt TEXT,
        acknowledged INTEGER NOT NULL DEFAULT 1,
        verifiedNumber TEXT,
        verifiedAt TEXT
      );
    `);

    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS scheduled_messages (
        clientId TEXT PRIMARY KEY NOT NULL,
        conversationId TEXT NOT NULL,
        kind TEXT NOT NULL,
        payloadJson TEXT NOT NULL,
        scheduledFor TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        failureReason TEXT,
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_scheduled_conv ON scheduled_messages(conversationId, scheduledFor);
    `);
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS saved_stickers (
        id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL,
        fileName TEXT NOT NULL,
        mime TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        size INTEGER NOT NULL,
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_saved_stickers_kind ON saved_stickers(kind, createdAt);
    `);
    this.ftsReady = await this.setupSearchIndex(db);
    this.db = db;
    return db;
  }

  async getLastSeq(): Promise<number> {
    const db = await this.open();
    const row = await db.getFirstAsync<{ v: string }>('SELECT v FROM meta WHERE k = ?', ['last_seq']);
    return row ? Number(row.v) || 0 : 0;
  }

  async setLastSeq(seq: number): Promise<void> {
    const db = await this.open();
    const current = await this.getLastSeq();
    if (seq > current) {
      await db.runAsync('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', ['last_seq', String(seq)]);
    }
  }

  async upsertConversation(conv: {
    id: string;
    peerUserId: string;
    peerName: string;
    peerEmail?: string;
    lastMessageText?: string;
    lastMessageAt?: string;
    incrementUnread?: boolean;
  }): Promise<void> {
    const db = await this.open();
    const existing = await db.getFirstAsync<ConversationRow>('SELECT * FROM conversations WHERE id = ?', [conv.id]);
    const peerName = conv.peerName || existing?.peerName || 'Unknown';
    const peerEmail = conv.peerEmail ?? existing?.peerEmail ?? '';
    const lastMessageText = conv.lastMessageText ?? existing?.lastMessageText ?? null;
    const lastMessageAt = conv.lastMessageAt ?? existing?.lastMessageAt ?? null;
    const unreadCount = (existing?.unreadCount ?? 0) + (conv.incrementUnread ? 1 : 0);
    const pinnedAt = existing?.pinnedAt ?? null;
    const archived = conv.incrementUnread ? 0 : (existing?.archived ?? 0);
    const muted = existing?.muted ?? 0;
    const disappearSeconds = existing?.disappearSeconds ?? 0;
    const timerUpdatedAt = existing?.timerUpdatedAt ?? null;

    await db.runAsync(
      `INSERT OR REPLACE INTO conversations
       (id, peerUserId, peerName, peerEmail, lastMessageText, lastMessageAt, unreadCount, pinnedAt, archived, muted, disappearSeconds, timerUpdatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [conv.id, conv.peerUserId, peerName, peerEmail, lastMessageText, lastMessageAt, unreadCount, pinnedAt, archived, muted, disappearSeconds, timerUpdatedAt],
    );
  }

  async setConversationPin(id: string, pinned: boolean): Promise<void> {
    const db = await this.open();
    await db.runAsync('UPDATE conversations SET pinnedAt = ? WHERE id = ?', [
      pinned ? new Date().toISOString() : null,
      id,
    ]);
  }

  async setConversationArchived(id: string, archived: boolean): Promise<void> {
    const db = await this.open();
    await db.runAsync('UPDATE conversations SET archived = ?, pinnedAt = CASE WHEN ? = 1 THEN NULL ELSE pinnedAt END WHERE id = ?', [
      archived ? 1 : 0,
      archived ? 1 : 0,
      id,
    ]);
  }

  async setConversationMuted(id: string, muted: boolean): Promise<void> {
    const db = await this.open();
    await db.runAsync('UPDATE conversations SET muted = ? WHERE id = ?', [muted ? 1 : 0, id]);
  }

  async listConversations(includeArchived = false): Promise<ConversationRow[]> {
    const db = await this.open();
    const where = includeArchived ? 'WHERE archived = 1' : 'WHERE archived = 0';
    return db.getAllAsync<ConversationRow>(
      `SELECT * FROM conversations ${where}
       ORDER BY CASE WHEN pinnedAt IS NOT NULL THEN 0 ELSE 1 END,
                COALESCE(pinnedAt, '') DESC,
                COALESCE(lastMessageAt, '') DESC`,
    );
  }

  async countArchivedConversations(): Promise<number> {
    const db = await this.open();
    const row = await db.getFirstAsync<{ cnt: number }>('SELECT COUNT(*) as cnt FROM conversations WHERE archived = 1');
    return row?.cnt ?? 0;
  }

  async getConversation(id: string): Promise<ConversationRow | null> {
    const db = await this.open();
    return db.getFirstAsync<ConversationRow>('SELECT * FROM conversations WHERE id = ?', [id]);
  }

  async markConversationRead(id: string): Promise<number> {
    const db = await this.open();
    await db.runAsync('UPDATE conversations SET unreadCount = 0 WHERE id = ?', [id]);
    const row = await db.getFirstAsync<{ maxSeq: number | null }>(
      'SELECT MAX(seq) as maxSeq FROM messages WHERE conversationId = ? AND isMine = 0',
      [id],
    );
    return row?.maxSeq ?? 0;
  }

  async insertOptimisticMessage(msg: Omit<MessageRow, 'messageId' | 'seq'>): Promise<void> {
    const db = await this.open();
    await db.runAsync(
      `INSERT OR IGNORE INTO messages (clientId, messageId, seq, conversationId, senderId, senderDeviceId, text, kind, payloadJson, status, createdAt, isMine, expiresAt)
       VALUES (?, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [msg.clientId, msg.conversationId, msg.senderId, msg.senderDeviceId, msg.text, msg.kind ?? 'text', msg.payloadJson ?? null, msg.status, msg.createdAt, msg.isMine, msg.expiresAt ?? null],
    );
  }

  async listPendingOutbox(): Promise<MessageRow[]> {
    const db = await this.open();
    return db.getAllAsync<MessageRow>(
      `SELECT * FROM messages WHERE isMine = 1 AND hidden = 0 AND status IN ('sending', 'failed') ORDER BY createdAt ASC`,
    );
  }

  async markMessageSending(clientId: string): Promise<void> {
    const db = await this.open();
    await db.runAsync(`UPDATE messages SET status = 'sending' WHERE clientId = ?`, [clientId]);
  }

  async markMessageSent(clientId: string, messageId: string, seq: number): Promise<void> {
    const db = await this.open();
    await db.runAsync(
      `UPDATE messages SET messageId = ?, seq = ?, status = CASE WHEN status IN ('sending', 'failed') THEN 'sent' ELSE status END WHERE clientId = ?`,
      [messageId, seq, clientId],
    );
  }

  async markMessageFailed(clientId: string): Promise<void> {
    const db = await this.open();
    await db.runAsync(`UPDATE messages SET status = 'failed' WHERE clientId = ?`, [clientId]);
  }

  async upsertIncomingMessage(msg: MessageRow): Promise<boolean> {
    const db = await this.open();
    const res = await db.runAsync(
      `INSERT OR IGNORE INTO messages (clientId, messageId, seq, conversationId, senderId, senderDeviceId, text, kind, payloadJson, status, createdAt, isMine, expiresAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [msg.clientId, msg.messageId, msg.seq, msg.conversationId, msg.senderId, msg.senderDeviceId, msg.text, msg.kind ?? 'text', msg.payloadJson ?? null, msg.status, msg.createdAt, msg.isMine, msg.expiresAt ?? null],
    );
    if (res.changes === 0 && msg.messageId) {
      await db.runAsync(
        `UPDATE messages SET messageId = COALESCE(messageId, ?), seq = CASE WHEN ? > seq THEN ? ELSE seq END WHERE clientId = ?`,
        [msg.messageId, msg.seq, msg.seq, msg.clientId],
      );
      return false;
    }
    return true;
  }

  async updateMessageStatus(messageId: string, clientId: string, status: DeliveryStatus): Promise<void> {
    const db = await this.open();
    const rank: Record<string, number> = { failed: 0, sending: 0, sent: 1, delivered: 2, read: 3 };
    const existing = await db.getFirstAsync<{ status: string }>(
      'SELECT status FROM messages WHERE messageId = ? OR clientId = ?',
      [messageId, clientId],
    );
    if (!existing) return;
    if ((rank[status] ?? 0) > (rank[existing.status] ?? 0)) {
      await db.runAsync('UPDATE messages SET status = ? WHERE messageId = ? OR clientId = ?', [status, messageId, clientId]);
    }
  }

  async listMessages(conversationId: string, limit = 60, beforeCreatedAt?: string): Promise<MessageRow[]> {
    const db = await this.open();
    const rows = beforeCreatedAt
      ? await db.getAllAsync(
          'SELECT * FROM messages WHERE conversationId = ? AND hidden = 0 AND (expiresAt IS NULL OR expiresAt > ?) AND createdAt < ? ORDER BY createdAt DESC, seq DESC LIMIT ?',
          [conversationId, new Date().toISOString(), beforeCreatedAt, limit],
        )
      : await db.getAllAsync(
          'SELECT * FROM messages WHERE conversationId = ? AND hidden = 0 AND (expiresAt IS NULL OR expiresAt > ?) ORDER BY createdAt DESC, seq DESC LIMIT ?',
          [conversationId, new Date().toISOString(), limit],
        );
    return (rows as MessageRow[]).reverse();
  }

  /**
   * Visible messages of a chat from `fromCreatedAt` (inclusive) up to the newest, oldest first. Used by search to jump to
   * an old match: the list stays contiguous with the latest messages.
   */
  async listMessagesFrom(conversationId: string, fromCreatedAt: string): Promise<MessageRow[]> {
    const db = await this.open();
    return db.getAllAsync<MessageRow>(
      'SELECT * FROM messages WHERE conversationId = ? AND hidden = 0 AND (expiresAt IS NULL OR expiresAt > ?) AND createdAt >= ? ORDER BY createdAt ASC, seq ASC',
      [conversationId, new Date().toISOString(), fromCreatedAt],
    );
  }

  // ---------------------------------------------------------------- Phase 7: message actions

  async getMessage(clientId: string): Promise<MessageRow | null> {
    const db = await this.open();
    return db.getFirstAsync<MessageRow>('SELECT * FROM messages WHERE clientId = ?', [clientId]);
  }

  /** Reactions of every message in a chat (emoji NULL rows are removal markers and are not returned). */
  async listReactions(conversationId: string): Promise<ReactionRow[]> {
    const db = await this.open();
    return db.getAllAsync<ReactionRow>(
      `SELECT r.target, r.senderId, r.emoji, r.ts FROM reactions r
       JOIN messages m ON m.clientId = r.target
       WHERE m.conversationId = ? AND m.hidden = 0 AND r.emoji IS NOT NULL
       ORDER BY r.ts ASC`,
      [conversationId],
    );
  }

  /** Last-writer-wins per (target, reactor). `emoji: null` removes. Returns true when something changed. */
  async setReaction(target: string, senderId: string, emoji: string | null, ts: string): Promise<boolean> {
    const db = await this.open();
    const existing = await db.getFirstAsync<{ ts: string; emoji: string | null }>(
      'SELECT ts, emoji FROM reactions WHERE target = ? AND senderId = ?',
      [target, senderId],
    );
    if (existing && ts <= existing.ts) return false;
    await db.runAsync('INSERT OR REPLACE INTO reactions (target, senderId, emoji, ts) VALUES (?, ?, ?, ?)', [
      target,
      senderId,
      emoji,
      ts,
    ]);
    return true;
  }

  /**
   * Votes of every visible poll in a chat. A withdrawn vote (`[]`, kept as a marker) is not returned.
   * Rows of hidden / deleted polls are already gone (see applyDelete / hideMessage).
   */
  async listPollVotes(conversationId: string): Promise<PollVoteRow[]> {
    const db = await this.open();
    const rows = await db.getAllAsync<{ target: string; voterId: string; choices: string; ts: string }>(
      `SELECT v.target, v.voterId, v.choices, v.ts FROM poll_votes v
       JOIN messages m ON m.clientId = v.target
       WHERE m.conversationId = ? AND m.hidden = 0 AND m.kind = 'poll'
       ORDER BY v.ts ASC`,
      [conversationId],
    );
    const out: PollVoteRow[] = [];
    for (const r of rows) {
      let choices: number[] = [];
      try {
        const parsed: unknown = JSON.parse(r.choices);
        if (Array.isArray(parsed)) choices = parsed.filter((c): c is number => Number.isInteger(c));
      } catch {
        choices = [];
      }
      if (choices.length > 0) out.push({ target: r.target, voterId: r.voterId, choices, ts: r.ts });
    }
    return out;
  }

  /** The stored vote timestamp of one voter on one poll (for last-writer-wins), or null. */
  async getPollVoteTs(target: string, voterId: string): Promise<string | null> {
    const db = await this.open();
    const row = await db.getFirstAsync<{ ts: string }>('SELECT ts FROM poll_votes WHERE target = ? AND voterId = ?', [
      target,
      voterId,
    ]);
    return row?.ts ?? null;
  }

  /**
   * Last-writer-wins per (poll, voter). `choices: []` withdraws the vote and is stored as a marker, so a late older
   * vote cannot resurrect it. Choices are stored sorted and de-duplicated. Returns true when something changed.
   * The caller (controlRules) has already checked that the vote fits the poll.
   */
  async setPollVote(target: string, voterId: string, choices: readonly number[], ts: string): Promise<boolean> {
    const db = await this.open();
    const existing = await this.getPollVoteTs(target, voterId);
    if (existing && ts <= existing) return false;
    const normalized = [...new Set(choices)].sort((a, b) => a - b);
    await db.runAsync('INSERT OR REPLACE INTO poll_votes (target, voterId, choices, ts) VALUES (?, ?, ?, ?)', [
      target,
      voterId,
      JSON.stringify(normalized),
      ts,
    ]);
    return true;
  }

  /** Replaces the text of a text message. Returns false when the row is not an editable text message. */
  async applyEdit(clientId: string, newText: string, ts: string): Promise<boolean> {
    const db = await this.open();
    const row = await this.getMessage(clientId);
    if (!row || row.kind !== 'text' || row.deletedAt || row.hidden) return false;
    let payload: Record<string, unknown>;
    try {
      payload = row.payloadJson ? (JSON.parse(row.payloadJson) as Record<string, unknown>) : { v: 1, type: 'text' };
    } catch {
      payload = { v: 1, type: 'text' };
    }
    payload['text'] = newText;
    await db.runAsync('UPDATE messages SET text = ?, payloadJson = ?, editedAt = ? WHERE clientId = ?', [
      newText,
      JSON.stringify(payload),
      ts,
      clientId,
    ]);
    return true;
  }

  /** "Delete for everyone": keep a visible tombstone, drop content, reactions and the star. */
  async applyDelete(clientId: string, ts: string): Promise<void> {
    const db = await this.open();
    await db.runAsync(
      `UPDATE messages SET text = ?, kind = 'deleted', payloadJson = NULL, deletedAt = ?, starred = 0, expiresAt = NULL WHERE clientId = ?`,
      [DELETED_TEXT, ts, clientId],
    );
    await db.runAsync('DELETE FROM reactions WHERE target = ?', [clientId]);
    await db.runAsync('DELETE FROM poll_votes WHERE target = ?', [clientId]);
  }

  /**
   * Local-only removal ("delete for me" and expiry). The row stays as an empty hidden tombstone so that a re-synced
   * copy (sync overlap, late delivery) is ignored by INSERT OR IGNORE instead of reappearing.
   */
  async hideMessage(clientId: string): Promise<void> {
    const db = await this.open();
    await db.runAsync(
      `UPDATE messages SET hidden = 1, text = '', kind = 'hidden', payloadJson = NULL, starred = 0, expiresAt = NULL WHERE clientId = ?`,
      [clientId],
    );
    await db.runAsync('DELETE FROM reactions WHERE target = ?', [clientId]);
    await db.runAsync('DELETE FROM poll_votes WHERE target = ?', [clientId]);
  }

  async setStarred(clientId: string, starred: boolean): Promise<void> {
    const db = await this.open();
    await db.runAsync('UPDATE messages SET starred = ? WHERE clientId = ? AND hidden = 0 AND deletedAt IS NULL', [
      starred ? 1 : 0,
      clientId,
    ]);
  }

  async listStarred(): Promise<StarredRow[]> {
    const db = await this.open();
    return db.getAllAsync<StarredRow>(
      `SELECT m.*, c.peerName AS peerName FROM messages m
       JOIN conversations c ON c.id = m.conversationId
       WHERE m.starred = 1 AND m.hidden = 0 AND m.deletedAt IS NULL
       ORDER BY m.createdAt DESC`,
    );
  }

  /** Applies a timer change if it is newer than the last one. Returns true when applied. */
  async setConversationTimer(id: string, seconds: number, ts: string): Promise<boolean> {
    const db = await this.open();
    const conv = await this.getConversation(id);
    if (!conv) return false;
    if (conv.timerUpdatedAt && ts <= conv.timerUpdatedAt) return false;
    await db.runAsync('UPDATE conversations SET disappearSeconds = ?, timerUpdatedAt = ? WHERE id = ?', [seconds, ts, id]);
    return true;
  }

  /** A centered local notice in the chat ("Disappearing messages: 24 hours"). Never sent, never notified. */
  async insertSystemMessage(conversationId: string, text: string, createdAt: string, clientId: string): Promise<void> {
    const db = await this.open();
    await db.runAsync(
      `INSERT OR IGNORE INTO messages (clientId, messageId, seq, conversationId, senderId, senderDeviceId, text, kind, payloadJson, status, createdAt, isMine)
       VALUES (?, NULL, 0, ?, '', '', ?, 'system', NULL, 'sent', ?, 0)`,
      [clientId, conversationId, text, createdAt],
    );
  }

  /** Recomputes the chat-list preview from the newest visible message (after a delete / edit / expiry). */
  async refreshConversationPreview(conversationId: string): Promise<void> {
    const db = await this.open();
    const last = await db.getFirstAsync<{ text: string; createdAt: string }>(
      `SELECT text, createdAt FROM messages WHERE conversationId = ? AND hidden = 0 AND kind != 'system'
       ORDER BY createdAt DESC, seq DESC LIMIT 1`,
      [conversationId],
    );
    await db.runAsync('UPDATE conversations SET lastMessageText = ? WHERE id = ?', [last?.text ?? null, conversationId]);
  }

  /**
   * Hides every message whose timer ran out. Returns the conversations to refresh and the media payloads whose
   * decrypted cache file must be deleted by the caller.
   */
  async purgeExpired(nowIso: string): Promise<{ conversationIds: string[]; mediaPayloads: string[] }> {
    const db = await this.open();
    const rows = await db.getAllAsync<{ clientId: string; conversationId: string; kind: string; payloadJson: string | null }>(
      `SELECT clientId, conversationId, kind, payloadJson FROM messages WHERE hidden = 0 AND expiresAt IS NOT NULL AND expiresAt <= ?`,
      [nowIso],
    );
    const conversationIds = new Set<string>();
    const mediaPayloads: string[] = [];
    for (const r of rows) {
      if (r.kind === 'media' && r.payloadJson) mediaPayloads.push(r.payloadJson);
      conversationIds.add(r.conversationId);
      await this.hideMessage(r.clientId);
    }
    // controls that never found their message are useless after a month
    const cutoff = new Date(Date.parse(nowIso) - 30 * 86_400_000).toISOString();
    await db.runAsync('DELETE FROM pending_controls WHERE createdAt < ?', [cutoff]);
    return { conversationIds: [...conversationIds], mediaPayloads };
  }

  // ---------------------------------------------------------------- Phase 9: local search

  /** 'fts' when the FTS5 index is active, 'like' when this SQLite build has no FTS5 (slower fallback). */
  get searchMode(): 'fts' | 'like' {
    return this.ftsReady ? 'fts' : 'like';
  }

  /**
   * Creates the FTS5 index and the triggers that keep it in sync with `messages` (insert, edit, delete for everyone,
   * delete for me, expiry purge). Only visible plain text rows are indexed. Returns false when FTS5 is missing.
   */
  private async setupSearchIndex(db: SQLite.SQLiteDatabase): Promise<boolean> {
    try {
      await db.execAsync(
        "CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, tokenize = 'unicode61 remove_diacritics 2')",
      );
      await db.execAsync(`
        CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages
        WHEN new.kind = 'text' AND new.hidden = 0 AND new.deletedAt IS NULL
        BEGIN
          INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
        END;
        CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF text, kind, hidden, deletedAt ON messages
        BEGIN
          DELETE FROM messages_fts WHERE rowid = old.rowid;
          INSERT INTO messages_fts(rowid, text)
            SELECT new.rowid, new.text WHERE new.kind = 'text' AND new.hidden = 0 AND new.deletedAt IS NULL;
        END;
        CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages
        BEGIN
          DELETE FROM messages_fts WHERE rowid = old.rowid;
        END;
      `);
      const built = await db.getFirstAsync<{ v: string }>('SELECT v FROM meta WHERE k = ?', ['fts_v1']);
      if (!built) await this.rebuildSearchIndex(db);
      return true;
    } catch {
      return false;
    }
  }

  /** Drops and refills the index from `messages` (first run after the upgrade, or repair). */
  async rebuildSearchIndex(existing?: SQLite.SQLiteDatabase): Promise<void> {
    const db = existing ?? (await this.open());
    await db.execAsync('DELETE FROM messages_fts');
    await db.execAsync(
      `INSERT INTO messages_fts(rowid, text)
       SELECT rowid, text FROM messages WHERE kind = 'text' AND hidden = 0 AND deletedAt IS NULL`,
    );
    await db.runAsync('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', ['fts_v1', '1']);
  }

  /**
   * Local-only search over visible text messages, newest first. Never returns hidden, deleted, system, media or
   * expired rows. `conversationId` limits it to one chat. Nothing here touches the network.
   */
  async searchMessages(query: string, conversationId?: string, limit = 50): Promise<SearchHit[]> {
    const db = await this.open();
    const tokens = searchTokens(query);
    if (tokens.length === 0) return [];
    const now = new Date().toISOString();
    const scope = conversationId ? ' AND m.conversationId = ?' : '';
    const scopeParams = conversationId ? [conversationId] : [];
    const cols = 'm.clientId, m.conversationId, m.senderId, m.isMine, m.text, m.createdAt, m.seq';
    const visible = `m.hidden = 0 AND m.deletedAt IS NULL AND m.kind = 'text' AND (m.expiresAt IS NULL OR m.expiresAt > ?)`;
    const order = 'ORDER BY m.createdAt DESC, m.seq DESC LIMIT ?';

    if (this.ftsReady) {
      try {
        const match = tokens.map((t) => `"${t}"*`).join(' ');
        return await db.getAllAsync<SearchHit>(
          `SELECT ${cols} FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
           WHERE messages_fts MATCH ? AND ${visible}${scope} ${order}`,
          [match, now, ...scopeParams, limit],
        );
      } catch {
        // fall through to LIKE
      }
    }
    const likes = tokens.map(() => 'm.text LIKE ?').join(' AND ');
    return await db.getAllAsync<SearchHit>(
      `SELECT ${cols} FROM messages m WHERE ${likes} AND ${visible}${scope} ${order}`,
      [...tokens.map((t) => `%${t}%`), now, ...scopeParams, limit],
    );
  }

  // ---------------------------------------------------------------- Phase 10: peer keys / verification

  /**
   * Records the peer's current (sorted) identity key set. First sight is stored silently (trust on first use),
   * a different set is stored and flagged as changed. An empty list never overwrites anything.
   */
  async observePeerKeys(userId: string, sortedKeys: string[], nowIso: string): Promise<'new' | 'same' | 'changed'> {
    if (sortedKeys.length === 0) return 'same';
    const db = await this.open();
    const json = JSON.stringify(sortedKeys);
    const row = await db.getFirstAsync<PeerKeysRow>('SELECT * FROM peer_keys WHERE userId = ?', [userId]);
    if (!row) {
      await db.runAsync(
        'INSERT INTO peer_keys (userId, keySetJson, firstSeenAt, changedAt, acknowledged, verifiedNumber, verifiedAt) VALUES (?, ?, ?, NULL, 1, NULL, NULL)',
        [userId, json, nowIso],
      );
      return 'new';
    }
    if (row.keySetJson === json) return 'same';
    await db.runAsync('UPDATE peer_keys SET keySetJson = ?, changedAt = ?, acknowledged = 0 WHERE userId = ?', [
      json,
      nowIso,
      userId,
    ]);
    return 'changed';
  }

  async getPeerKeys(userId: string): Promise<PeerKeysRow | null> {
    const db = await this.open();
    return db.getFirstAsync<PeerKeysRow>('SELECT * FROM peer_keys WHERE userId = ?', [userId]);
  }

  /** The user saw (or dismissed) the "safety number changed" notice. */
  async acknowledgePeerKeyChange(userId: string): Promise<void> {
    const db = await this.open();
    await db.runAsync('UPDATE peer_keys SET acknowledged = 1 WHERE userId = ?', [userId]);
  }

  /** Stores the confirmed 60-digit number, or `null` to remove the verification. False when the peer is unknown. */
  async setPeerVerified(userId: string, number: string | null, nowIso: string): Promise<boolean> {
    const db = await this.open();
    const res = await db.runAsync(
      'UPDATE peer_keys SET verifiedNumber = ?, verifiedAt = ?, acknowledged = 1 WHERE userId = ?',
      [number, number ? nowIso : null, userId],
    );
    return res.changes > 0;
  }

  // ---------------------------------------------------------------- Phase 10b: local copy of my blocks

  /** The user ids I blocked, as last seen from the server (the server list is the source of truth). */
  async getBlockedIds(): Promise<string[]> {
    const db = await this.open();
    const row = await db.getFirstAsync<{ v: string }>('SELECT v FROM meta WHERE k = ?', ['blocked_v1']);
    if (!row) return [];
    try {
      const parsed: unknown = JSON.parse(row.v);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  async setBlockedIds(ids: string[]): Promise<void> {
    const db = await this.open();
    await db.runAsync('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', ['blocked_v1', JSON.stringify([...new Set(ids)])]);
  }

  // ---------------------------------------------------------------- Phase 13b: devices seen with a signed prekey (PROTOCOL.md 26.6)

  async getPrekeySeen(): Promise<string[]> {
    const db = await this.open();
    const row = await db.getFirstAsync<{ v: string }>('SELECT v FROM meta WHERE k = ?', ['prekey_seen_v1']);
    if (!row) return [];
    try {
      const parsed: unknown = JSON.parse(row.v);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  async setPrekeySeen(ids: string[]): Promise<void> {
    const db = await this.open();
    await db.runAsync('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', ['prekey_seen_v1', JSON.stringify([...new Set(ids)])]);
  }

  // controls that arrived before their target message
  async addPendingControl(c: { clientId: string; target: string; conversationId: string; senderId: string; payloadJson: string; createdAt: string }): Promise<void> {
    const db = await this.open();
    await db.runAsync(
      'INSERT OR IGNORE INTO pending_controls (clientId, target, conversationId, senderId, payloadJson, createdAt) VALUES (?, ?, ?, ?, ?, ?)',
      [c.clientId, c.target, c.conversationId, c.senderId, c.payloadJson, c.createdAt],
    );
  }

  async takePendingControls(target: string): Promise<Array<{ clientId: string; conversationId: string; senderId: string; payloadJson: string; createdAt: string }>> {
    const db = await this.open();
    const rows = await db.getAllAsync<{ clientId: string; conversationId: string; senderId: string; payloadJson: string; createdAt: string }>(
      'SELECT clientId, conversationId, senderId, payloadJson, createdAt FROM pending_controls WHERE target = ? ORDER BY createdAt ASC',
      [target],
    );
    if (rows.length > 0) await db.runAsync('DELETE FROM pending_controls WHERE target = ?', [target]);
    return rows;
  }

  // outbox for control messages (edit / delete / reaction / timer sent while offline)
  async enqueueControl(c: { clientId: string; conversationId: string; payloadJson: string; createdAt: string }): Promise<void> {
    const db = await this.open();
    await db.runAsync(
      'INSERT OR IGNORE INTO control_outbox (clientId, conversationId, payloadJson, createdAt, attempts) VALUES (?, ?, ?, ?, 0)',
      [c.clientId, c.conversationId, c.payloadJson, c.createdAt],
    );
  }

  async listControlOutbox(): Promise<ControlOutboxRow[]> {
    const db = await this.open();
    return db.getAllAsync<ControlOutboxRow>('SELECT * FROM control_outbox ORDER BY createdAt ASC');
  }

  async removeControl(clientId: string): Promise<void> {
    const db = await this.open();
    await db.runAsync('DELETE FROM control_outbox WHERE clientId = ?', [clientId]);
  }

  async bumpControlAttempts(clientId: string): Promise<void> {
    const db = await this.open();
    await db.runAsync('UPDATE control_outbox SET attempts = attempts + 1 WHERE clientId = ?', [clientId]);
  }


  // ---------------- groups (Phase 8c) ----------------
  async upsertGroup(g: Partial<GroupRow> & { id: string }): Promise<void> {
    const db = await this.open();
    const existing = await this.getGroup(g.id);
    const next: GroupRow = {
      id: g.id,
      name: g.name ?? existing?.name ?? 'Encrypted Group',
      description: g.description ?? existing?.description ?? '',
      infoVersion: g.infoVersion ?? existing?.infoVersion ?? 0,
      role: g.role ?? existing?.role ?? 'member',
      senderKeyEpoch: g.senderKeyEpoch ?? existing?.senderKeyEpoch ?? 0,
      memberCount: g.memberCount ?? existing?.memberCount ?? 1,
    };
    await db.runAsync(
      'INSERT OR REPLACE INTO groups (id, name, description, infoVersion, role, senderKeyEpoch, memberCount) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [next.id, next.name, next.description, next.infoVersion, next.role, next.senderKeyEpoch, next.memberCount],
    );
    const convId = 'g:' + g.id;
    await db.runAsync(
      'INSERT OR IGNORE INTO conversations (id, peerUserId, peerName, peerEmail, unreadCount, isGroup) VALUES (?, ?, ?, ?, 0, 1)',
      [convId, g.id, next.name, ''],
    );
    await db.runAsync('UPDATE conversations SET peerName = ?, isGroup = 1 WHERE id = ?', [next.name, convId]);
  }

  async getGroup(groupId: string): Promise<GroupRow | null> {
    const db = await this.open();
    return (await db.getFirstAsync<GroupRow>('SELECT * FROM groups WHERE id = ?', [groupId])) ?? null;
  }

  async listGroups(): Promise<GroupRow[]> {
    const db = await this.open();
    return db.getAllAsync<GroupRow>('SELECT * FROM groups ORDER BY name ASC');
  }

  async replaceGroupMembers(groupId: string, members: GroupMemberRow[]): Promise<void> {
    const db = await this.open();
    await db.runAsync('DELETE FROM group_members WHERE groupId = ?', [groupId]);
    for (const m of members) {
      await db.runAsync(
        'INSERT INTO group_members (groupId, userId, role, joinedAt) VALUES (?, ?, ?, ?)',
        [groupId, m.userId, m.role, m.joinedAt],
      );
    }
  }

  async listGroupMembers(groupId: string): Promise<GroupMemberRow[]> {
    const db = await this.open();
    return db.getAllAsync<GroupMemberRow>('SELECT * FROM group_members WHERE groupId = ? ORDER BY joinedAt ASC', [groupId]);
  }

  async getGroupMemberRole(groupId: string, userId: string): Promise<'owner' | 'admin' | 'member' | null> {
    const db = await this.open();
    const row = await db.getFirstAsync<{ role: 'owner' | 'admin' | 'member' }>(
      'SELECT role FROM group_members WHERE groupId = ? AND userId = ?',
      [groupId, userId],
    );
    return row?.role ?? null;
  }

  async getGroupSendChain(groupId: string): Promise<GroupSendChainRow | null> {
    const db = await this.open();
    return (await db.getFirstAsync<GroupSendChainRow>('SELECT * FROM group_send_chains WHERE groupId = ?', [groupId])) ?? null;
  }

  async saveGroupSendChain(row: GroupSendChainRow): Promise<void> {
    const db = await this.open();
    await db.runAsync(
      'INSERT OR REPLACE INTO group_send_chains (groupId, epoch, chainIndex, chainKeyB64) VALUES (?, ?, ?, ?)',
      [row.groupId, row.epoch, row.chainIndex, row.chainKeyB64],
    );
  }

  async getGroupRecvChain(groupId: string, senderDeviceId: string, epoch: number): Promise<GroupRecvChainRow | null> {
    const db = await this.open();
    return (
      (await db.getFirstAsync<GroupRecvChainRow>(
        'SELECT * FROM group_recv_chains WHERE groupId = ? AND senderDeviceId = ? AND epoch = ?',
        [groupId, senderDeviceId, epoch],
      )) ?? null
    );
  }

  async saveGroupRecvChain(row: GroupRecvChainRow): Promise<void> {
    const db = await this.open();
    await db.runAsync(
      'INSERT OR REPLACE INTO group_recv_chains (groupId, senderDeviceId, epoch, nextIndex, chainKeyB64, skippedJson) VALUES (?, ?, ?, ?, ?, ?)',
      [row.groupId, row.senderDeviceId, row.epoch, row.nextIndex, row.chainKeyB64, row.skippedJson],
    );
  }

  async deleteStaleGroupChains(groupId: string, activeEpoch: number): Promise<void> {
    const db = await this.open();
    await db.runAsync('DELETE FROM group_recv_chains WHERE groupId = ? AND epoch < ?', [groupId, activeEpoch]);
    await db.runAsync('DELETE FROM group_send_chains WHERE groupId = ? AND epoch < ?', [groupId, activeEpoch]);
  }

  async parkGroupMessage(row: ParkedGroupMessageRow): Promise<void> {
    const db = await this.open();
    await db.runAsync(
      'INSERT OR IGNORE INTO parked_group_messages (clientId, messageId, seq, groupId, senderId, senderDeviceId, msgClass, payloadJson, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [row.clientId, row.messageId, row.seq, row.groupId, row.senderId, row.senderDeviceId, row.msgClass, row.payloadJson, row.createdAt, row.expiresAt],
    );
  }

  async takeParkedGroupMessages(groupId: string, senderDeviceId: string): Promise<ParkedGroupMessageRow[]> {
    const db = await this.open();
    const rows = await db.getAllAsync<ParkedGroupMessageRow>(
      'SELECT * FROM parked_group_messages WHERE groupId = ? AND senderDeviceId = ? ORDER BY seq ASC',
      [groupId, senderDeviceId],
    );
    if (rows.length > 0) {
      await db.runAsync('DELETE FROM parked_group_messages WHERE groupId = ? AND senderDeviceId = ?', [groupId, senderDeviceId]);
    }
    return rows;
  }

  async removeGroupLocally(groupId: string): Promise<void> {
    const db = await this.open();
    await db.runAsync('DELETE FROM groups WHERE id = ?', [groupId]);
    await db.runAsync('DELETE FROM group_members WHERE groupId = ?', [groupId]);
    await db.runAsync('DELETE FROM group_send_chains WHERE groupId = ?', [groupId]);
    await db.runAsync('DELETE FROM group_recv_chains WHERE groupId = ?', [groupId]);
    await db.runAsync('DELETE FROM parked_group_messages WHERE groupId = ?', [groupId]);
    await db.runAsync('DELETE FROM scheduled_messages WHERE conversationId = ?', ['g:' + groupId]);
    await db.runAsync('DELETE FROM conversations WHERE id = ?', ['g:' + groupId]);
  }

  // ---------------------------------------------------------------- scheduled messages (section 24.1)

  async insertScheduled(row: Omit<ScheduledRow, 'status' | 'failureReason'>): Promise<void> {
    const db = await this.open();
    await db.runAsync(
      `INSERT OR REPLACE INTO scheduled_messages (clientId, conversationId, kind, payloadJson, scheduledFor, status, failureReason, createdAt)
       VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?)`,
      [row.clientId, row.conversationId, row.kind, row.payloadJson, row.scheduledFor, row.createdAt],
    );
  }

  async getScheduled(clientId: string): Promise<ScheduledRow | null> {
    const db = await this.open();
    return db.getFirstAsync<ScheduledRow>('SELECT * FROM scheduled_messages WHERE clientId = ?', [clientId]);
  }

  /** All scheduled messages, soonest first; one chat only when `conversationId` is given. */
  async listScheduled(conversationId?: string): Promise<ScheduledRow[]> {
    const db = await this.open();
    if (conversationId) {
      return db.getAllAsync<ScheduledRow>(
        'SELECT * FROM scheduled_messages WHERE conversationId = ? ORDER BY scheduledFor ASC, createdAt ASC',
        [conversationId],
      );
    }
    return db.getAllAsync<ScheduledRow>('SELECT * FROM scheduled_messages ORDER BY scheduledFor ASC, createdAt ASC');
  }

  /** New time and/or payload for a pending row (reschedule). A failed row becomes pending again. */
  async updateScheduled(clientId: string, patch: { payloadJson?: string; scheduledFor?: string }): Promise<void> {
    const db = await this.open();
    const row = await this.getScheduled(clientId);
    if (!row) return;
    await db.runAsync(
      `UPDATE scheduled_messages SET payloadJson = ?, scheduledFor = ?, status = 'pending', failureReason = NULL WHERE clientId = ?`,
      [patch.payloadJson ?? row.payloadJson, patch.scheduledFor ?? row.scheduledFor, clientId],
    );
  }

  async markScheduledFailed(clientId: string, reason: string): Promise<void> {
    const db = await this.open();
    await db.runAsync(`UPDATE scheduled_messages SET status = 'failed', failureReason = ? WHERE clientId = ?`, [reason, clientId]);
  }

  async deleteScheduled(clientId: string): Promise<void> {
    const db = await this.open();
    await db.runAsync('DELETE FROM scheduled_messages WHERE clientId = ?', [clientId]);
  }

  // ---------------------------------------------------------------- stickers and GIFs (section 25.2)

  async countSavedStickers(): Promise<number> {
    const db = await this.open();
    const row = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM saved_stickers');
    return row ? Number(row.n) : 0;
  }

  /** Adds an item. Throws `sticker_limit` when the library already holds 200 items. */
  async insertSavedSticker(row: SavedStickerRow): Promise<void> {
    const db = await this.open();
    if ((await this.countSavedStickers()) >= SAVED_LIMIT) throw new Error('sticker_limit');
    await db.runAsync(
      'INSERT INTO saved_stickers (id, kind, fileName, mime, width, height, size, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [row.id, row.kind, row.fileName, row.mime, row.width, row.height, row.size, row.createdAt],
    );
  }

  /** Newest first; one library only when `kind` is given. */
  async listSavedStickers(kind?: 'sticker' | 'gif'): Promise<SavedStickerRow[]> {
    const db = await this.open();
    if (kind) {
      return db.getAllAsync<SavedStickerRow>('SELECT * FROM saved_stickers WHERE kind = ? ORDER BY createdAt DESC, id DESC', [kind]);
    }
    return db.getAllAsync<SavedStickerRow>('SELECT * FROM saved_stickers ORDER BY createdAt DESC, id DESC');
  }

  async getSavedSticker(id: string): Promise<SavedStickerRow | null> {
    const db = await this.open();
    return db.getFirstAsync<SavedStickerRow>('SELECT * FROM saved_stickers WHERE id = ?', [id]);
  }

  /** Removes the row and its Recents entry; returns the row so the caller can delete the file. */
  async deleteSavedSticker(id: string): Promise<SavedStickerRow | null> {
    const db = await this.open();
    const row = await this.getSavedSticker(id);
    if (!row) return null;
    await db.runAsync('DELETE FROM saved_stickers WHERE id = ?', [id]);
    const recents = (await this.getRecentStickerRefs()).filter((r) => r !== `s:${id}`);
    await db.runAsync('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', ['sticker_recents', JSON.stringify(recents)]);
    return row;
  }

  /** Recents, newest first (at most 30 refs, see stickerRules). */
  async getRecentStickerRefs(): Promise<string[]> {
    const db = await this.open();
    const row = await db.getFirstAsync<{ v: string }>('SELECT v FROM meta WHERE k = ?', ['sticker_recents']);
    return parseRecents(row?.v);
  }

  async pushRecentSticker(ref: string): Promise<void> {
    const db = await this.open();
    const next = pushRecent(await this.getRecentStickerRefs(), ref);
    await db.runAsync('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', ['sticker_recents', JSON.stringify(next)]);
  }

  async clearAll(): Promise<void> {
    if (this.db) {
      await this.db.closeAsync();
      this.db = null;
    }
    await SQLite.deleteDatabaseAsync('pookie.db').catch(() => undefined);
    await this.kv.delete(DB_KEY_STORE);
  }
}
