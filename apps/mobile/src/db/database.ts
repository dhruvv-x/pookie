import * as SQLite from 'expo-sqlite';
import type { DeliveryStatus } from '@pookie/shared';
import { getSodium } from '../auth/sodium';
import type { KeyValueStore } from '../lib/kvStore';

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
}

const DB_KEY_STORE = 'pookie.db.key';

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export class LocalDatabase {
  private db: SQLite.SQLiteDatabase | null = null;
  private initPromise: Promise<SQLite.SQLiteDatabase> | null = null;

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
    `);

    await db.execAsync('ALTER TABLE conversations ADD COLUMN pinnedAt TEXT').catch(() => undefined);
    await db.execAsync('ALTER TABLE conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0').catch(() => undefined);
    await db.execAsync('ALTER TABLE conversations ADD COLUMN muted INTEGER NOT NULL DEFAULT 0').catch(() => undefined);
    await db.execAsync("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'").catch(() => undefined);
    await db.execAsync('ALTER TABLE messages ADD COLUMN payloadJson TEXT').catch(() => undefined);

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

    await db.runAsync(
      `INSERT OR REPLACE INTO conversations
       (id, peerUserId, peerName, peerEmail, lastMessageText, lastMessageAt, unreadCount, pinnedAt, archived, muted)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [conv.id, conv.peerUserId, peerName, peerEmail, lastMessageText, lastMessageAt, unreadCount, pinnedAt, archived, muted],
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
      `INSERT OR IGNORE INTO messages (clientId, messageId, seq, conversationId, senderId, senderDeviceId, text, kind, payloadJson, status, createdAt, isMine)
       VALUES (?, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [msg.clientId, msg.conversationId, msg.senderId, msg.senderDeviceId, msg.text, msg.kind ?? 'text', msg.payloadJson ?? null, msg.status, msg.createdAt, msg.isMine],
    );
  }

  async listPendingOutbox(): Promise<MessageRow[]> {
    const db = await this.open();
    return db.getAllAsync<MessageRow>(
      `SELECT * FROM messages WHERE isMine = 1 AND status IN ('sending', 'failed') ORDER BY createdAt ASC`,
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
      `INSERT OR IGNORE INTO messages (clientId, messageId, seq, conversationId, senderId, senderDeviceId, text, kind, payloadJson, status, createdAt, isMine)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [msg.clientId, msg.messageId, msg.seq, msg.conversationId, msg.senderId, msg.senderDeviceId, msg.text, msg.kind ?? 'text', msg.payloadJson ?? null, msg.status, msg.createdAt, msg.isMine],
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
await db.runAsync('UPDATE messages SET status = ? WHERE messageId = ? OR clientId = ?', [
status,
messageId,
clientId,
]);
}
}
async listMessages(conversationId: string, limit = 60, beforeCreatedAt?: string): Promise<MessageRow[]> {
const db = await this.open();
const rows = beforeCreatedAt
? await db.getAllAsync(
'SELECT * FROM messages WHERE conversationId = ? AND createdAt < ? ORDER BY createdAt DESC, seq DESC LIMIT ?',
[conversationId, beforeCreatedAt, limit],
)
: await db.getAllAsync(
'SELECT * FROM messages WHERE conversationId = ? ORDER BY createdAt DESC, seq DESC LIMIT ?',
[conversationId, limit],
);
return (rows as MessageRow[]).reverse();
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
