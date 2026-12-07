import { AppState } from 'react-native';
import { io, type Socket } from 'socket.io-client';
import {
  isControlPayload,
  LIMITS,
  payloadSchema,
  summarizeContent,
  truncatePreview,
  wireClassFor,
  type ClientToServerEvents,
  type ContentPayload,
  type ControlPayload,
  type DeviceInfo,
  type LookupResponse,
  type PlaintextPayload,
  type PrivacyLevel,
  type ReplyRef,
  type ServerToClientEvents,
  type WireMessage,
} from '@pookie/shared';
import type { ApiClient } from '../api/client';
import { uuidV4FromBytes, type DeviceIdentity } from '../auth/deviceCrypto';
import type { DeviceIdentityStore } from '../auth/deviceIdentityStore';
import {
  decryptEnvelope,
  encryptEnvelopes,
  UnsupportedPayloadError,
  type TargetDevice,
} from '../auth/messageCrypto';
import type { SessionManager } from '../auth/session';
import { getSodium } from '../auth/sodium';
import {
  canDeleteForEveryone,
  canEditNow,
  computeExpiresAt,
  decideControl,
  timerLabel,
  type ControlTarget,
} from '../chat/controlRules';
import type { ConversationRow, LocalDatabase, MessageRow } from '../db/database';
import { config } from '../lib/config';
import {
  deleteCachedMedia,
  downloadAndDecryptMedia,
  encryptAndUploadMedia,
  type EncryptedMediaDescriptor,
} from '../media/mediaCrypto';
import { shouldNotify } from '../push/policy';

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export interface PeerPresence {
  online: boolean;
  lastSeen: string | null;
}

export interface PrivacySettings {
  lastSeen: PrivacyLevel;
  readReceipts: boolean;
  profilePhoto: PrivacyLevel;
}


/** A control message that could not be delivered after this many tries is dropped (the local change stays). */
const MAX_CONTROL_ATTEMPTS = 8;
const PURGE_INTERVAL_MS = 30_000;

function peerOfConversation(conversationId: string, myId: string): string {
  return conversationId.split(':').find((id) => id !== myId) ?? '';
}

function mediaOf(payloadJson: string | null | undefined): Pick<EncryptedMediaDescriptor, 'mediaId' | 'name'> | null {
  if (!payloadJson) return null;
  try {
    const p = JSON.parse(payloadJson) as { type?: string; mediaId?: string; name?: string };
    return p.type === 'media' && p.mediaId && p.name ? { mediaId: p.mediaId, name: p.name } : null;
  } catch {
    return null;
  }
}

export class ChatService {
  private socket: TypedSocket | null = null;
  private listeners = new Set<() => void>();
  private typingUsers = new Map<string, ReturnType<typeof setTimeout>>();
  private presenceMap = new Map<string, PeerPresence>();
  private activeConversationId: string | null = null;
  private flushingOutbox = false;
  private syncInFlight: Promise<void> | null = null;
  private syncAgain = false;
  private incomingHook: (() => void) | null = null;
  private readReceiptsEnabled = true;
  private flushingControls = false;
  private purgeTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly session: SessionManager,
    private readonly identity: DeviceIdentityStore,
    private readonly api: ApiClient,
    private readonly db: LocalDatabase,
  ) {}

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    for (const fn of this.listeners) fn();
  }

  setActiveConversation(conversationId: string | null) {
    this.activeConversationId = conversationId;
  }

  /**
   * Called once per batch that stored at least one NEW message which deserves a notification (not mine, not muted,
   * not in the chat that is open on screen). The hook shows the generic local notification (Phase 6).
   */
  setIncomingHook(fn: (() => void) | null) {
    this.incomingHook = fn;
  }

  /**
   * Entry point for a data-only push (PROTOCOL.md section 10): make sure the socket is up, sync, decrypt locally.
   * Also safe when the app is already connected. When the app is NOT in the foreground and this call had to open the
   * socket itself, the socket is closed again afterwards so the user does not look "online" to their contacts.
   */
  async wakeAndSync(timeoutMs = 10_000): Promise<void> {
    if (this.socket?.connected) {
      await this.syncNow();
      return;
    }
    await this.connect();
    const sock = this.socket;
    if (!sock) return; // no session
    const connected = await new Promise<boolean>((resolve) => {
      if (sock.connected) return resolve(true);
      const timer = setTimeout(() => resolve(false), timeoutMs);
      sock.once('connect', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    try {
      if (connected) {
        // the 'connect' handler already started a sync (+ outbox flush); wait for it instead of starting a second one
        await (this.syncInFlight ?? this.syncNow());
        await this.flushOutbox();
      }
    } finally {
      if (AppState.currentState !== 'active') this.disconnect();
    }
  }

  isPeerTyping(peerUserId: string): boolean {
    return this.typingUsers.has(peerUserId);
  }

  getPeerPresence(peerUserId: string): PeerPresence {
    return this.presenceMap.get(peerUserId) ?? { online: false, lastSeen: null };
  }

  async refreshPresence(peerUserId: string): Promise<PeerPresence> {
    const current = this.presenceMap.get(peerUserId);
    if (current?.online) return current;
    try {
      const res = await this.api.request<PeerPresence>('GET', `/api/users/${encodeURIComponent(peerUserId)}/presence`);
      const merged: PeerPresence = { online: current?.online ?? res.online, lastSeen: res.lastSeen };
      this.presenceMap.set(peerUserId, merged);
      this.notify();
      return merged;
    } catch {
      return current ?? { online: false, lastSeen: null };
    }
  }

  async getPrivacy(): Promise<PrivacySettings> {
    const res = await this.api.request<{ privacy: PrivacySettings }>('GET', '/api/users/privacy');
    this.readReceiptsEnabled = res.privacy.readReceipts;
    return res.privacy;
  }

  async updatePrivacy(patch: Partial<PrivacySettings>): Promise<PrivacySettings> {
    const res = await this.api.request<{ privacy: PrivacySettings }>('PATCH', '/api/users/privacy', patch);
    this.readReceiptsEnabled = res.privacy.readReceipts;
    this.notify();
    return res.privacy;
  }

  async connect(): Promise<void> {
    if (this.socket?.connected) return;
    let token: string;
    try {
      token = await this.session.getFreshAccessToken();
    } catch {
      return;
    }

    this.disconnect();

    const sock: TypedSocket = io(config.apiUrl, {
      transports: ['websocket'],
      auth: { token },
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
    });

    sock.on('connect', () => {
      void this.syncNow().then(() => this.flushOutbox());
    });

    sock.on('connect_error', async (err) => {
      if (err.message === 'token_expired') {
        try {
          const fresh = (await this.session.refresh()).accessToken;
          if (this.socket) {
            this.socket.auth = { token: fresh };
            this.socket.connect();
          }
        } catch {
          // refresh failed: the session manager ends the session if the refresh token is dead
        }
      }
    });

    sock.on('message:new', (msg) => {
      void this.handleIncoming([msg]);
    });

    sock.on('message:status', ({ messageId, clientId, status }) => {
      void this.db.updateMessageStatus(messageId, clientId, status).then(() => this.notify());
    });

    sock.on('typing', ({ from, isTyping }) => {
      const prev = this.typingUsers.get(from);
      if (prev) clearTimeout(prev);
      if (isTyping) {
        const timer = setTimeout(() => {
          this.typingUsers.delete(from);
          this.notify();
        }, 5000);
        this.typingUsers.set(from, timer);
      } else {
        this.typingUsers.delete(from);
      }
      this.notify();
    });

    sock.on('presence:update', ({ userId, online, lastSeen }) => {
      const prev = this.presenceMap.get(userId);
      this.presenceMap.set(userId, {
        online,
        lastSeen: lastSeen ?? prev?.lastSeen ?? null,
      });
      this.notify();
    });

    sock.on('session:revoked', () => {
      void this.session.end();
    });

    this.socket = sock;
    this.startPurgeTimer();
  }

  /** Disappearing messages: delete expired ones locally while the app is running (Phase 7). */
  private startPurgeTimer(): void {
    if (this.purgeTimer) return;
    void this.purgeExpiredNow();
    this.purgeTimer = setInterval(() => void this.purgeExpiredNow(), PURGE_INTERVAL_MS);
  }

  async purgeExpiredNow(): Promise<void> {
    try {
      const { conversationIds, mediaPayloads } = await this.db.purgeExpired(new Date().toISOString());
      for (const pj of mediaPayloads) {
        const media = mediaOf(pj);
        if (media) deleteCachedMedia(media);
      }
      for (const id of conversationIds) await this.db.refreshConversationPreview(id);
      if (conversationIds.length > 0) this.notify();
    } catch {
      // the next tick tries again
    }
  }

  disconnect(): void {
    if (this.purgeTimer) {
      clearInterval(this.purgeTimer);
      this.purgeTimer = null;
    }
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
    this.typingUsers.clear();
  }

  async flushOutbox(): Promise<void> {
    if (this.flushingOutbox || !this.socket?.connected) return;
    this.flushingOutbox = true;
    try {
      const stored = await this.session.get();
      if (!stored) return;
      const myIdentity = await this.identity.getOrCreate();
      const pending = await this.db.listPendingOutbox();

      for (const msg of pending) {
        if (!this.socket?.connected) break;
        const conv = await this.db.getConversation(msg.conversationId);
        if (!conv) continue;
        await this.db.markMessageSending(msg.clientId);
        this.notify();
        try {
          const parsedPayload: PlaintextPayload = msg.payloadJson
            ? payloadSchema.parse(JSON.parse(msg.payloadJson))
            : { v: 1, type: 'text', text: msg.text };
          await this.transmitDirectPayload({
            clientId: msg.clientId,
            peerUserId: conv.peerUserId,
            peerEmail: conv.peerEmail || undefined,
            payload: parsedPayload,
            myIdentity,
            attempt: 1,
          });
        } catch {
          await this.db.markMessageFailed(msg.clientId);
          this.notify();
        }
      }
      await this.flushControls();
    } finally {
      this.flushingOutbox = false;
    }
  }

  /** Sends queued edits / deletes / reactions / timer changes (they were stored first, so offline works). */
  async flushControls(): Promise<void> {
    if (this.flushingControls || !this.socket?.connected) return;
    this.flushingControls = true;
    try {
      const myIdentity = await this.identity.getOrCreate();
      for (const c of await this.db.listControlOutbox()) {
        if (!this.socket?.connected) break;
        const conv = await this.db.getConversation(c.conversationId);
        if (!conv) {
          await this.db.removeControl(c.clientId);
          continue;
        }
        try {
          const parsed = payloadSchema.parse(JSON.parse(c.payloadJson));
          await this.transmitDirectPayload({
            clientId: c.clientId,
            peerUserId: conv.peerUserId,
            peerEmail: conv.peerEmail || undefined,
            payload: parsed,
            myIdentity,
            attempt: 1,
          });
          await this.db.removeControl(c.clientId);
        } catch {
          const tooOld = Date.now() - Date.parse(c.createdAt) > 7 * 86_400_000;
          if (c.attempts + 1 >= MAX_CONTROL_ATTEMPTS || tooOld) await this.db.removeControl(c.clientId);
          else await this.db.bumpControlAttempts(c.clientId);
        }
      }
    } finally {
      this.flushingControls = false;
    }
  }

  async retryMessage(clientId: string): Promise<void> {
    await this.db.markMessageSending(clientId);
    this.notify();
    await this.flushOutbox();
  }

  /** Single flight: a sync requested while one runs is not dropped, it runs once more right after. */
  async syncNow(): Promise<void> {
    if (this.syncInFlight) {
      this.syncAgain = true;
      return this.syncInFlight;
    }
    this.syncInFlight = (async () => {
      do {
        this.syncAgain = false;
        await this.runSync();
      } while (this.syncAgain);
    })().finally(() => {
      this.syncInFlight = null;
    });
    return this.syncInFlight;
  }

  private async runSync(): Promise<void> {
    if (!this.socket?.connected) return;
    const lastSeq = await this.db.getLastSeq();
    let cursor = Math.max(0, lastSeq - 20);
    let hasMore = true;

    while (hasMore && this.socket?.connected) {
      const res = await new Promise<{ messages: WireMessage[]; hasMore: boolean } | null>((resolve) => {
        this.socket!.emit('sync:request', { afterSeq: cursor, limit: 200 }, (ack) => {
          resolve(ack.ok ? ack.data : null);
        });
      });
      if (!res) break;
      if (res.messages.length > 0) {
        await this.handleIncoming(res.messages);
        cursor = Math.max(cursor, ...res.messages.map((m) => m.seq));
      }
      hasMore = res.hasMore && res.messages.length > 0;
    }
    await this.purgeExpiredNow();
  }


  private async handleIncoming(messages: WireMessage[]): Promise<void> {
    const stored = await this.session.get();
    if (!stored) return;
    const myIdentity = await this.identity.getOrCreate();
    const me = stored.user;

    const deliveredSeqs: number[] = [];
    const previewsToRefresh = new Set<string>();
    let maxSeq = 0;
    let notifyCount = 0;

    for (const m of messages) {
      if (m.seq > maxSeq) maxSeq = m.seq;
      const env = m.envelopes?.find((e) => e.deviceId === myIdentity.deviceId);
      if (!env) continue;

      let payload: PlaintextPayload | null = null;
      let failure: 'decrypt' | 'unsupported' | null = null;
      try {
        payload = await decryptEnvelope({
          myIdentity,
          senderDeviceId: m.senderDevice,
          clientId: m.clientId,
          envelope: env,
        });
      } catch (e) {
        failure = e instanceof UnsupportedPayloadError ? 'unsupported' : 'decrypt';
      }

      const isMine = m.sender === me.id;

      // Control messages (edit / delete / reaction / timer) are never bubbles, never unread, never notified.
      // The wire class and the real payload type must agree; anything else is dropped.
      if (m.class === 'control' || (payload && isControlPayload(payload))) {
        if (m.class === 'control' && payload && isControlPayload(payload)) {
          await this.applyControl(m, payload, isMine, me.id, previewsToRefresh);
        }
        if (!isMine) deliveredSeqs.push(m.seq);
        continue;
      }

      let text: string;
      let kind = 'text';
      let payloadJson: string | null = null;
      let expiresAt: string | null = null;
      if (payload && !isControlPayload(payload)) {
        text = summarizeContent(payload);
        kind = payload.type;
        payloadJson = JSON.stringify(payload);
        expiresAt = computeExpiresAt(m.createdAt, payload.ttl);
      } else {
        text = failure === 'unsupported' ? '[Unsupported message. Update POOKIE]' : '[Unable to decrypt message]';
      }

      // A disappearing message that already ran out (late sync): do not resurrect it, and do not notify.
      if (expiresAt && expiresAt <= new Date().toISOString()) {
        if (!isMine) deliveredSeqs.push(m.seq);
        continue;
      }

      const inserted = await this.db.upsertIncomingMessage({
        clientId: m.clientId,
        messageId: m.messageId,
        seq: m.seq,
        conversationId: m.conversationId,
        senderId: m.sender,
        senderDeviceId: m.senderDevice,
        text,
        kind,
        payloadJson,
        status: m.status,
        createdAt: m.createdAt,
        isMine: isMine ? 1 : 0,
        expiresAt,
      });

      // Edits / deletes / reactions that raced ahead of this message.
      let removedByPending = false;
      if (inserted) {
        const applied = await this.applyPendingControls(m.clientId, m.conversationId, previewsToRefresh);
        removedByPending = applied.deleted;
      }

      const existingConv = await this.db.getConversation(m.conversationId);
      const peerUserId = isMine ? existingConv?.peerUserId ?? peerOfConversation(m.conversationId, me.id) : m.sender;
      const isCurrentlyOpen = this.activeConversationId === m.conversationId;

      await this.db.upsertConversation({
        id: m.conversationId,
        peerUserId,
        peerName: existingConv?.peerName ?? 'New Contact',
        peerEmail: existingConv?.peerEmail ?? '',
        lastMessageText: text,
        lastMessageAt: m.createdAt,
        incrementUnread: inserted && !isMine && !isCurrentlyOpen && !removedByPending,
      });

      if (
        shouldNotify({
          isMine,
          isNew: inserted && !removedByPending,
          muted: existingConv?.muted === 1,
          isOpenChat: isCurrentlyOpen,
          appActive: AppState.currentState === 'active',
        })
      ) {
        notifyCount++;
      }

      if (!isMine) {
        deliveredSeqs.push(m.seq);
        if (isCurrentlyOpen && this.readReceiptsEnabled) {
          this.socket?.emit('message:read', { conversationId: m.conversationId, upToSeq: m.seq });
        }
      }
    }

    for (const id of previewsToRefresh) await this.db.refreshConversationPreview(id);
    if (maxSeq > 0) await this.db.setLastSeq(maxSeq);
    if (deliveredSeqs.length > 0 && this.socket?.connected) {
      this.socket.emit('message:delivered', { seqs: deliveredSeqs });
    }
    this.notify();
    if (notifyCount > 0) this.incomingHook?.();
  }

  // ------------------------------------------------------------------ control messages (Phase 7)

  private async applyControl(
    m: Pick<WireMessage, 'clientId' | 'conversationId' | 'sender' | 'createdAt'>,
    control: ControlPayload,
    isMine: boolean,
    myId: string,
    previewsToRefresh: Set<string>,
  ): Promise<void> {
    const conv = await this.db.getConversation(m.conversationId);
    const targetRow = control.type === 'timer' ? null : await this.db.getMessage(control.target);
    const target: ControlTarget | null =
      targetRow && !targetRow.hidden
        ? {
            conversationId: targetRow.conversationId,
            senderId: targetRow.senderId,
            kind: targetRow.kind ?? 'text',
            deletedAt: targetRow.deletedAt ?? null,
            editedAt: targetRow.editedAt ?? null,
          }
        : null;

    // A message this user removed locally must not make later controls wait forever.
    if (targetRow?.hidden) return;

    const decision = decideControl(control, {
      senderId: m.sender,
      conversationId: m.conversationId,
      createdAt: m.createdAt,
      target,
      timerUpdatedAt: conv?.timerUpdatedAt ?? null,
    });

    switch (decision.action) {
      case 'edit':
        if (await this.db.applyEdit(decision.target, decision.text, m.createdAt)) previewsToRefresh.add(m.conversationId);
        break;
      case 'delete': {
        const media = mediaOf(targetRow?.payloadJson);
        await this.db.applyDelete(decision.target, m.createdAt);
        if (media) deleteCachedMedia(media);
        previewsToRefresh.add(m.conversationId);
        break;
      }
      case 'react':
        await this.db.setReaction(decision.target, m.sender, decision.emoji, m.createdAt);
        break;
      case 'timer': {
        if (!conv) {
          await this.db.upsertConversation({
            id: m.conversationId,
            peerUserId: peerOfConversation(m.conversationId, myId),
            peerName: 'New Contact',
          });
        }
        if (await this.db.setConversationTimer(m.conversationId, decision.seconds, m.createdAt)) {
          const who = isMine ? 'You' : (conv?.peerName ?? 'Your contact');
          const what = decision.seconds > 0 ? `set disappearing messages to ${timerLabel(decision.seconds)}` : 'turned off disappearing messages';
          await this.db.insertSystemMessage(m.conversationId, `${who} ${what}`, m.createdAt, `sys-${m.clientId}`);
        }
        break;
      }
      case 'wait':
        await this.db.addPendingControl({
          clientId: m.clientId,
          target: control.type === 'timer' ? '' : control.target,
          conversationId: m.conversationId,
          senderId: m.sender,
          payloadJson: JSON.stringify(control),
          createdAt: m.createdAt,
        });
        break;
      case 'ignore':
        break;
    }
  }

  /** The target of earlier-arrived controls is now stored: apply them in order. */
  private async applyPendingControls(
    targetClientId: string,
    conversationId: string,
    previewsToRefresh: Set<string>,
  ): Promise<{ deleted: boolean }> {
    const pending = await this.db.takePendingControls(targetClientId);
    if (pending.length === 0) return { deleted: false };
    const stored = await this.session.get();
    const myId = stored?.user.id ?? '';
    let deleted = false;
    for (const p of pending) {
      const parsed = payloadSchema.safeParse(JSON.parse(p.payloadJson));
      if (!parsed.success || !isControlPayload(parsed.data)) continue;
      if (p.conversationId !== conversationId) continue;
      await this.applyControl(
        { clientId: p.clientId, conversationId: p.conversationId, sender: p.senderId, createdAt: p.createdAt },
        parsed.data,
        p.senderId === myId,
        myId,
        previewsToRefresh,
      );
      if (parsed.data.type === 'delete') deleted = true;
    }
    previewsToRefresh.add(conversationId);
    return { deleted: deleted && (await this.db.getMessage(targetClientId))?.deletedAt != null };
  }

  /** Stores the control first (so it survives being offline), then tries to send it. */
  private async queueControl(conversationId: string, payload: ControlPayload): Promise<void> {
    const sodium = await getSodium();
    await this.db.enqueueControl({
      clientId: uuidV4FromBytes(sodium.randombytes_buf(16)),
      conversationId,
      payloadJson: JSON.stringify(payload),
      createdAt: new Date().toISOString(),
    });
    void this.flushControls();
  }

  // ------------------------------------------------------------------ message actions (Phase 7)

  /** Build the quote that goes inside a reply. The preview is a copy, so it survives delete / expiry of the original. */
  buildReplyRef(row: MessageRow): ReplyRef | null {
    if (row.hidden || row.deletedAt || row.kind === 'system' || row.kind === 'deleted' || !row.clientId) return null;
    return {
      ref: row.clientId,
      senderId: row.senderId,
      preview: truncatePreview(row.text),
    };
  }

  /** `emoji: null` removes my reaction. */
  async reactTo(conversationId: string, targetClientId: string, emoji: string | null): Promise<void> {
    const stored = await this.session.get();
    const row = await this.db.getMessage(targetClientId);
    if (!stored || !row || row.hidden || row.deletedAt || row.conversationId !== conversationId) return;
    await this.db.setReaction(targetClientId, stored.user.id, emoji, new Date().toISOString());
    this.notify();
    await this.queueControl(conversationId, { v: 1, type: 'reaction', target: targetClientId, emoji });
  }

  async editMessage(conversationId: string, clientId: string, newText: string): Promise<void> {
    const text = newText.trim();
    const row = await this.db.getMessage(clientId);
    if (!row || row.conversationId !== conversationId || !canEditNow(row)) {
      throw new Error('This message can no longer be edited');
    }
    if (!text || text.length > LIMITS.maxTextChars || text === row.text) return;
    await this.db.applyEdit(clientId, text, new Date().toISOString());
    await this.db.refreshConversationPreview(conversationId);
    this.notify();
    await this.queueControl(conversationId, { v: 1, type: 'edit', target: clientId, text });
  }

  async deleteForEveryone(conversationId: string, clientId: string): Promise<void> {
    const row = await this.db.getMessage(clientId);
    if (!row || row.conversationId !== conversationId || !canDeleteForEveryone(row)) {
      throw new Error('This message cannot be deleted for everyone');
    }
    const media = mediaOf(row.payloadJson);
    await this.db.applyDelete(clientId, new Date().toISOString());
    if (media) deleteCachedMedia(media);
    await this.db.refreshConversationPreview(conversationId);
    this.notify();
    await this.queueControl(conversationId, { v: 1, type: 'delete', target: clientId });
  }

  /** Local only: nothing is sent. */
  async deleteForMe(clientId: string): Promise<void> {
    const row = await this.db.getMessage(clientId);
    if (!row) return;
    const media = mediaOf(row.payloadJson);
    await this.db.hideMessage(clientId);
    if (media) deleteCachedMedia(media);
    await this.db.refreshConversationPreview(row.conversationId);
    this.notify();
  }

  /** Local only: starring never leaves the device. */
  async toggleStar(clientId: string): Promise<boolean> {
    const row = await this.db.getMessage(clientId);
    if (!row) return false;
    const next = row.starred !== 1;
    await this.db.setStarred(clientId, next);
    this.notify();
    return next;
  }

  async setDisappearing(conversationId: string, seconds: number): Promise<void> {
    if (!(LIMITS.disappearingPresets as readonly number[]).includes(seconds)) throw new Error('Unsupported timer');
    const conv = await this.db.getConversation(conversationId);
    if (!conv || conv.disappearSeconds === seconds) return;
    const ts = new Date().toISOString();
    if (!(await this.db.setConversationTimer(conversationId, seconds, ts))) return;
    const sodium = await getSodium();
    const what = seconds > 0 ? `set disappearing messages to ${timerLabel(seconds)}` : 'turned off disappearing messages';
    await this.db.insertSystemMessage(conversationId, `You ${what}`, ts, `sys-${uuidV4FromBytes(sodium.randombytes_buf(16))}`);
    this.notify();
    await this.queueControl(conversationId, { v: 1, type: 'timer', seconds });
  }

  /** Re-send a message to another chat. The origin is not disclosed; media is re-encrypted for the new peer. */
  async forwardMessage(row: MessageRow, target: ConversationRow): Promise<void> {
    if (row.hidden || row.deletedAt || !row.payloadJson) throw new Error('This message cannot be forwarded');
    const parsed = payloadSchema.safeParse(JSON.parse(row.payloadJson));
    if (!parsed.success || isControlPayload(parsed.data)) throw new Error('This message cannot be forwarded');
    // a forward starts fresh: no quote of the old chat, and the target chat's own timer applies
    const base = { ...parsed.data, forwarded: true as const, replyTo: undefined, ttl: undefined };
    const common = {
      conversationId: target.id,
      peerUserId: target.peerUserId,
      peerEmail: target.peerEmail || undefined,
      peerName: target.peerName,
    };

    if (base.type === 'media') {
      const localUri = await this.resolveMediaUri(base);
      await this.sendMediaFile({
        ...common,
        localUri,
        mediaKind: base.mediaKind,
        mime: base.mime,
        name: base.name,
        durationMs: base.durationMs,
        caption: base.caption,
        forwarded: true,
      });
      return;
    }
    const payload: ContentPayload =
      base.type === 'location' ? { ...base, liveUntil: undefined, label: base.label === 'Live Location' ? 'Location' : base.label } : base;
    await this.sendDirectPayload({ ...common, payload });
  }

  // ------------------------------------------------------------------ sending

  async lookupUserByEmail(email: string): Promise<LookupResponse> {
    const clean = email.trim().toLowerCase();
    return this.api.request<LookupResponse>('GET', `/api/users/lookup?email=${encodeURIComponent(clean)}`);
  }

  async startDirectChat(peer: LookupResponse, email: string): Promise<string> {
    const stored = await this.session.get();
    if (!stored) throw new Error('Not signed in');
    const conversationId = [stored.user.id, peer.id].sort().join(':');
    await this.db.upsertConversation({
      id: conversationId,
      peerUserId: peer.id,
      peerName: peer.displayName,
      peerEmail: email.trim().toLowerCase(),
    });
    this.notify();
    return conversationId;
  }

  async sendDirectText(params: {
    conversationId: string;
    peerUserId: string;
    peerEmail?: string;
    peerName: string;
    text: string;
    replyTo?: ReplyRef;
  }): Promise<void> {
    const trimmed = params.text.trim();
    if (!trimmed) return;
    await this.sendDirectPayload({
      conversationId: params.conversationId,
      peerUserId: params.peerUserId,
      peerEmail: params.peerEmail,
      peerName: params.peerName,
      payload: { v: 1, type: 'text', text: trimmed.slice(0, LIMITS.maxTextChars), ...(params.replyTo ? { replyTo: params.replyTo } : {}) },
    });
  }

  async resolveMediaUri(descriptor: EncryptedMediaDescriptor): Promise<string> {
    return downloadAndDecryptMedia({ session: this.session, descriptor });
  }

  async sendMediaFile(params: {
    conversationId: string;
    peerUserId: string;
    peerEmail?: string;
    peerName: string;
    localUri: string;
    mediaKind: 'image' | 'video' | 'audio' | 'file';
    mime: string;
    name: string;
    durationMs?: number;
    caption?: string;
    forwarded?: boolean;
    replyTo?: ReplyRef;
  }): Promise<void> {
    const desc = await encryptAndUploadMedia({
      session: this.session,
      peerUserId: params.peerUserId,
      localUri: params.localUri,
      mediaKind: params.mediaKind,
      mime: params.mime,
      name: params.name,
      durationMs: params.durationMs,
    });
    await this.sendDirectPayload({
      conversationId: params.conversationId,
      peerUserId: params.peerUserId,
      peerEmail: params.peerEmail,
      peerName: params.peerName,
      payload: {
        v: 1,
        type: 'media',
        ...desc,
        caption: params.caption,
        ...(params.forwarded ? { forwarded: true as const } : {}),
        ...(params.replyTo ? { replyTo: params.replyTo } : {}),
      },
    });
  }

  /** Stores the message locally first (optimistic, works offline) and then tries to send it. */
  async sendDirectPayload(params: {
    conversationId: string;
    peerUserId: string;
    peerEmail?: string;
    peerName: string;
    payload: ContentPayload;
  }): Promise<void> {
    const stored = await this.session.get();
    if (!stored) throw new Error('Not signed in');
    const myIdentity = await this.identity.getOrCreate();

    // The conversation's disappearing timer is stamped into every new message (inside the encrypted payload).
    const conv = await this.db.getConversation(params.conversationId);
    const payload: ContentPayload =
      params.payload.ttl === undefined && conv && conv.disappearSeconds > 0
        ? { ...params.payload, ttl: conv.disappearSeconds }
        : params.payload;

    const sodium = await getSodium();
    const clientId = uuidV4FromBytes(sodium.randombytes_buf(16));
    const createdAt = new Date().toISOString();
    const summary = summarizeContent(payload);
    const payloadJson = JSON.stringify(payload);

    await this.db.upsertConversation({
      id: params.conversationId,
      peerUserId: params.peerUserId,
      peerName: params.peerName,
      peerEmail: params.peerEmail,
      lastMessageText: summary,
      lastMessageAt: createdAt,
    });

    await this.db.insertOptimisticMessage({
      clientId,
      conversationId: params.conversationId,
      senderId: stored.user.id,
      senderDeviceId: myIdentity.deviceId,
      text: summary,
      kind: payload.type,
      payloadJson,
      status: 'sending',
      createdAt,
      isMine: 1,
      expiresAt: computeExpiresAt(createdAt, payload.ttl),
    });
    this.notify();

    try {
      await this.transmitDirectPayload({
        clientId,
        peerUserId: params.peerUserId,
        peerEmail: params.peerEmail,
        payload,
        myIdentity,
        attempt: 1,
      });
    } catch {
      await this.db.markMessageFailed(clientId);
      this.notify();
    }
  }

  private async transmitDirectPayload(params: {
    clientId: string;
    peerUserId: string;
    peerEmail?: string;
    payload: PlaintextPayload;
    myIdentity: DeviceIdentity;
    attempt: number;
  }): Promise<void> {
    if (!this.socket?.connected) await this.connect();
    if (!this.socket?.connected) throw new Error('Offline: queued in outbox');

    const targets: TargetDevice[] = [];
    if (params.peerEmail) {
      const lookup = await this.lookupUserByEmail(params.peerEmail);
      targets.push(...lookup.devices);
    } else {
      const peerDevices = await this.api.request<{ devices: TargetDevice[] }>(
        'GET',
        `/api/users/${encodeURIComponent(params.peerUserId)}/devices`,
      );
      targets.push(...peerDevices.devices);
    }

    const myDevices = await this.api.request<{ devices: Array<DeviceInfo & Partial<TargetDevice>> }>(
      'GET',
      '/api/devices',
    );
    for (const d of myDevices.devices) {
      if (d.deviceId !== params.myIdentity.deviceId && d.identityKey && d.signingKey && d.identityKeySignature) {
        targets.push({
          deviceId: d.deviceId,
          identityKey: d.identityKey,
          signingKey: d.signingKey,
          identityKeySignature: d.identityKeySignature,
        });
      }
    }

    const envelopes = await encryptEnvelopes({
      senderIdentity: params.myIdentity,
      recipients: targets,
      clientId: params.clientId,
      payload: params.payload,
    });

    // The server learns only the coarse class. Edits, deletes, reactions and timers are all "control".
    const wireClass = wireClassFor(params.payload);
    const ttl = isControlPayload(params.payload) ? undefined : params.payload.ttl;
    const ack = await new Promise<{ ok: true; data: { messageId: string; seq: number } } | { ok: false; error: string }>(
      (resolve) => {
        this.socket!.emit(
          'message:sendDirect',
          {
            clientId: params.clientId,
            to: params.peerUserId,
            class: wireClass,
            envelopes,
            ...(ttl ? { expiresInSeconds: ttl } : {}),
          },
          resolve,
        );
      },
    );

    if (!ack.ok) {
      if (ack.error === 'device_set_changed' && params.attempt < 2) {
        return this.transmitDirectPayload({ ...params, attempt: params.attempt + 1 });
      }
      throw new Error(ack.error);
    }

    await this.db.markMessageSent(params.clientId, ack.data.messageId, ack.data.seq);
    if (ack.data.seq > 0) await this.db.setLastSeq(ack.data.seq);
    this.notify();
  }

  sendTyping(peerUserId: string, isTyping: boolean) {
    if (this.socket?.connected) {
      this.socket.emit('typing', { to: peerUserId, isTyping });
    }
  }

  async markRead(conversationId: string): Promise<void> {
    const upToSeq = await this.db.markConversationRead(conversationId);
    if (upToSeq > 0 && this.socket?.connected && this.readReceiptsEnabled) {
      this.socket.emit('message:read', { conversationId, upToSeq });
    }
    this.notify();
  }
}
