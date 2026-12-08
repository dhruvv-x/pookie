import { groupConversationId, type GroupPayload, type GroupSignal, type GroupSummary, type ScheduledItem } from '@pookie/shared';
import { canAcceptGroupInfo, canAcceptSkd, decideGroupControl } from '../chat/groupRules';
import { decryptAnyDirectEnvelope, decryptGroupPayloadWithSodium, encryptGroupPayloadWithSodium, encryptGroupSignalEnvelopes, generateSenderSendChain, signSkdPayload, verifySkdPayload, type GroupSodium, type ReceiveChain, type SendChain } from '../crypto/groupCrypto';
import { base64ToBytes, bytesToBase64 } from '../lib/base64';
import { AppState } from 'react-native';
import { io, type Socket } from 'socket.io-client';
import {
  displayProblem,
  effectiveDisplay,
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
  type MediaDisplay,
  type PlaintextPayload,
  type PrivacyLevel,
  type ReplyRef,
  type ServerToClientEvents,
  type WireMessage,
} from '@pookie/shared';
import type { ApiClient } from '../api/client';
import { ApiError } from '../api/errors';
import { uuidV4FromBytes, type DeviceIdentity } from '../auth/deviceCrypto';
import { checkPrekeyDowngrade } from '../auth/prekeys';
import type { DeviceIdentityStore } from '../auth/deviceIdentityStore';
import {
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
import { isValidVote, normalizeChoices, pollInfoOf } from '../chat/poll';
import {
  checkScheduleWindow,
  decideScheduleOutcome,
  scheduleWindowMessage,
  sentTimeFor,
  type ServerScheduleStatus,
} from '../chat/scheduleRules';
import type { ConversationRow, LocalDatabase, MessageRow, ScheduledRow } from '../db/database';
import { config } from '../lib/config';
import {
  deleteCachedMedia,
  downloadAndDecryptMedia,
  encryptAndUploadMedia,
  type EncryptedMediaDescriptor,
} from '../media/mediaCrypto';
import { isGroupConversationId, mediaTargetFor } from '../media/mediaTarget';
import { shouldNotify } from '../push/policy';
import { computeNumber, deriveSafetyView, keySetOf, showKeyChangeBanner, type SafetyView } from '../chat/peerSafety';
import type { BlockedUser, ReportUserInput } from '@pookie/shared';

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

/** What a control payload may point at: the stored row, hidden rows count as "not there". Polls carry their shape. */
function toControlTarget(row: MessageRow | null): ControlTarget | null {
  if (!row || row.hidden) return null;
  return {
    conversationId: row.conversationId,
    senderId: row.senderId,
    kind: row.kind ?? 'text',
    deletedAt: row.deletedAt ?? null,
    editedAt: row.editedAt ?? null,
    ...(row.kind === 'poll' ? { poll: pollInfoOf(row.payloadJson) } : {}),
  };
}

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
      void this.rotatePrekeyIfDue()
        .then(() => this.syncNow())
        .then(() => this.flushOutbox())
        .then(() => this.reconcileScheduled());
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

    sock.on('schedule:update', ({ clientId, status, failureReason }) => {
      void this.applyScheduleOutcome(clientId, { status, ...(failureReason ? { failureReason } : {}) }).catch(() => undefined);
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
      await this.syncGroups();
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
          if (c.conversationId.startsWith('g:')) {
            // Group controls (votes, reactions, edits, deletes, timers) go through the group channel (PROTOCOL.md 23).
            await this.sendGroupPayload(c.conversationId.slice(2), parsed);
            if (!this.socket?.connected) throw new Error('Offline: control kept in the outbox');
            await this.db.removeControl(c.clientId);
            continue;
          }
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

  /** Section 26.5: rotate the signed prekey when it is 7 days old (checked after every connect). Never blocks the sync. */
  private async rotatePrekeyIfDue(): Promise<void> {
    try {
      const myIdentity = await this.identity.getOrCreate();
      await this.identity.prekeys.rotateIfDue(myIdentity, async (p) => {
        try {
          await this.api.request('PUT', '/api/devices/me/prekey', p);
        } catch (err) {
          // 409 prekey_id_reused: the server already has this id (an earlier upload was not confirmed locally). That is fine.
          if (!(err instanceof ApiError && err.code === 'prekey_id_reused')) throw err;
        }
      });
    } catch {
      // offline or server error: it is tried again after the next connect
    }
  }

  private async runSync(): Promise<void> {
    if (!this.socket?.connected) return;
    const syncStartedAt = Date.now();
    let finished = false;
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
      // The server says "more" but sent nothing: the sync did NOT reach the end, so it is not finished (26.5).
      if (res.hasMore && res.messages.length === 0) break;
      hasMore = res.hasMore;
      if (!hasMore) finished = true;
    }
    // Retired prekey private keys go only after a sync that started late enough finished with hasMore = false (26.5).
    if (finished) await this.identity.prekeys.purge(syncStartedAt).catch(() => undefined);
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
      if (m.kind === 'group') {
        if (await this.handleIncomingGroup(m, myIdentity, me.id, previewsToRefresh)) {
          notifyCount++;
        }
        if (m.sender !== me.id) deliveredSeqs.push(m.seq);
        continue;
      }
      const env = m.envelopes?.find((e) => e.deviceId === myIdentity.deviceId);
      if (!env) continue;

      let payload: PlaintextPayload | null = null;
      let failure: 'decrypt' | 'unsupported' | null = null;
      try {
        const res = await decryptAnyDirectEnvelope({
          myIdentity,
          senderDeviceId: m.senderDevice,
          clientId: m.clientId,
          envelope: env,
          prekeyLookup: (id) => this.identity.prekeys.find(id),
        });
        if (res.kind === 'signal') {
          await this.handleIncomingGroupSignal(m, res.data, myIdentity, me.id, previewsToRefresh);
          if (m.sender !== me.id) deliveredSeqs.push(m.seq);
          continue;
        }
        payload = res.data;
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


  // ------------------------------------------------------------------ groups (Phase 8c)

  private async getGroupSodium(): Promise<GroupSodium> {
    const sodium = (await getSodium()) as unknown as GroupSodium;
    await sodium.ready;
    return sodium;
  }

  async syncGroups(): Promise<void> {
    try {
      const res = await this.api.request<{ groups: GroupSummary[] }>('GET', '/api/groups');
      for (const g of res.groups) {
        await this.db.upsertGroup({
          id: g.id,
          role: g.role,
          senderKeyEpoch: g.senderKeyEpoch,
          memberCount: g.memberCount,
        });
        await this.db.replaceGroupMembers(
          g.id,
          g.members.map((m) => ({ groupId: g.id, userId: m.userId, role: m.role, joinedAt: m.joinedAt })),
        );
      }
      this.notify();
    } catch { /* ignore offline group sync */ }
  }

  async syncGroup(groupId: string): Promise<GroupSummary | null> {
    try {
      const g = await this.api.request<GroupSummary>('GET', '/api/groups/' + encodeURIComponent(groupId));
      await this.db.upsertGroup({
        id: g.id,
        role: g.role,
        senderKeyEpoch: g.senderKeyEpoch,
        memberCount: g.memberCount,
      });
      await this.db.replaceGroupMembers(
        g.id,
        g.members.map((m) => ({ groupId: g.id, userId: m.userId, role: m.role, joinedAt: m.joinedAt })),
      );
      this.notify();
      return g;
    } catch {
      return null;
    }
  }

  private async ensureSendChain(groupId: string, epoch: number): Promise<SendChain> {
    const existing = await this.db.getGroupSendChain(groupId);
    if (existing && existing.epoch === epoch) {
      return { epoch: existing.epoch, index: existing.chainIndex, chainKey: base64ToBytes(existing.chainKeyB64) };
    }
    const sodium = await this.getGroupSodium();
    const fresh = generateSenderSendChain(sodium, epoch);
    await this.db.saveGroupSendChain({
      groupId,
      epoch: fresh.epoch,
      chainIndex: fresh.index,
      chainKeyB64: bytesToBase64(fresh.chainKey),
    });
    await this.distributeSendChain(groupId, fresh);
    return fresh;
  }

  private async distributeSendChain(groupId: string, chain: SendChain, onlyUserIds?: string[]): Promise<void> {
    const stored = await this.session.get();
    if (!stored) return;
    const myIdentity = await this.identity.getOrCreate();
    const sodium = await this.getGroupSodium();

    const devsRes = await this.api.request<{ devices: Array<TargetDevice & { userId: string }> }>(
      'GET',
      '/api/groups/' + encodeURIComponent(groupId) + '/devices',
    );
    const targets = devsRes.devices.filter((d) => {
      if (d.deviceId === myIdentity.deviceId) return false;
      if (onlyUserIds && !onlyUserIds.includes(d.userId)) return false;
      return true;
    });
    if (targets.length === 0) return;

    const chainKeyB64 = bytesToBase64(chain.chainKey);
    const signature = signSkdPayload(sodium, myIdentity, {
      groupId,
      epoch: chain.epoch,
      chainIndex: chain.index,
      chainKey: chainKeyB64,
    });
    const signal: GroupSignal = {
      v: 1,
      type: 'skd',
      groupId,
      epoch: chain.epoch,
      chainIndex: chain.index,
      chainKey: chainKeyB64,
      signature,
    };

    await this.guardPrekeyDowngrade(targets, false);
    const byUser = new Map<string, TargetDevice[]>();
    for (const t of targets) {
      const list = byUser.get(t.userId) ?? [];
      list.push(t);
      byUser.set(t.userId, list);
    }

    if (!this.socket?.connected) await this.connect();
    for (const [toUserId, userTargets] of byUser.entries()) {
      const clientId = uuidV4FromBytes(sodium.randombytes_buf(16));
      const envelopes = await encryptGroupSignalEnvelopes({
        senderIdentity: myIdentity,
        recipients: userTargets,
        clientId,
        signal,
      });
      if (envelopes.length === 0 || !this.socket?.connected) continue;
      await new Promise((resolve) => {
        this.socket!.emit('message:sendDirect', { clientId, to: toUserId, class: 'control', envelopes }, resolve);
      });
    }
  }

  private async broadcastGroupInfo(groupId: string, onlyUserIds?: string[]): Promise<void> {
    const grp = await this.db.getGroup(groupId);
    if (!grp) return;
    const myIdentity = await this.identity.getOrCreate();
    const sodium = await this.getGroupSodium();
    const devsRes = await this.api.request<{ devices: Array<TargetDevice & { userId: string }> }>(
      'GET',
      '/api/groups/' + encodeURIComponent(groupId) + '/devices',
    );
    const targets = devsRes.devices.filter((d) => {
      if (d.deviceId === myIdentity.deviceId) return false;
      if (onlyUserIds && !onlyUserIds.includes(d.userId)) return false;
      return true;
    });
    if (targets.length === 0) return;

    const signal: GroupSignal = {
      v: 1,
      type: 'groupinfo',
      groupId,
      name: grp.name,
      ...(grp.description ? { description: grp.description } : {}),
      version: grp.infoVersion,
    };
    await this.guardPrekeyDowngrade(targets, false);
    const byUser = new Map<string, TargetDevice[]>();
    for (const t of targets) {
      const list = byUser.get(t.userId) ?? [];
      list.push(t);
      byUser.set(t.userId, list);
    }
    if (!this.socket?.connected) await this.connect();
    for (const [toUserId, userTargets] of byUser.entries()) {
const clientId = uuidV4FromBytes(sodium.randombytes_buf(16));
const envelopes = await encryptGroupSignalEnvelopes({
senderIdentity: myIdentity,
recipients: userTargets,
clientId,
signal,
});
if (envelopes.length === 0 || !this.socket?.connected) continue;
await new Promise((resolve) => {
this.socket!.emit('message:sendDirect', { clientId, to: toUserId, class: 'control', envelopes }, resolve);
});
}
}
private async onGroupChanged(p: { groupId: string; epoch: number; change: string }): Promise<void> {
const summary = await this.syncGroup(p.groupId);
if (!summary) {
await this.db.removeGroupLocally(p.groupId);
this.notify();
return;
}
if (p.change === 'member_removed') {
await this.db.deleteStaleGroupChains(p.groupId, summary.senderKeyEpoch);
await this.ensureSendChain(p.groupId, summary.senderKeyEpoch);
} else if (p.change === 'member_added') {
const chain = await this.ensureSendChain(p.groupId, summary.senderKeyEpoch);
await this.distributeSendChain(p.groupId, chain);
await this.broadcastGroupInfo(p.groupId);
}
}
async createGroup(params: { name: string; description?: string; memberEmails: string[] }): Promise<string> {
const stored = await this.session.get();
if (!stored) throw new Error('Not signed in');
const memberIds: string[] = [];
for (const email of params.memberEmails) {
const clean = email.trim().toLowerCase();
if (!clean) continue;
const u = await this.lookupUserByEmail(clean);
if (u.id !== stored.user.id) memberIds.push(u.id);
}
if (memberIds.length === 0) throw new Error('Add at least one valid member email');
const summary = await this.api.request<GroupSummary>('POST', '/api/groups', { memberIds });
await this.db.upsertGroup({
id: summary.id,
name: params.name.trim() || 'Encrypted Group',
description: params.description?.trim() ?? '',
infoVersion: 1,
role: summary.role,
senderKeyEpoch: summary.senderKeyEpoch,
memberCount: summary.memberCount,
});
await this.db.replaceGroupMembers(
summary.id,
summary.members.map((m) => ({ groupId: summary.id, userId: m.userId, role: m.role, joinedAt: m.joinedAt })),
);
const chain = await this.ensureSendChain(summary.id, summary.senderKeyEpoch);
await this.distributeSendChain(summary.id, chain);
await this.broadcastGroupInfo(summary.id);
this.notify();
return groupConversationId(summary.id);
}
async addGroupMembersByEmail(groupId: string, emails: string[]): Promise<void> {
const userIds: string[] = [];
for (const e of emails) {
const clean = e.trim().toLowerCase();
if (!clean) continue;
const u = await this.lookupUserByEmail(clean);
userIds.push(u.id);
}
if (userIds.length === 0) return;
const summary = await this.api.request<GroupSummary>('POST', '/api/groups/' + encodeURIComponent(groupId) + '/members', { userIds });
await this.db.upsertGroup({ id: summary.id, role: summary.role, senderKeyEpoch: summary.senderKeyEpoch, memberCount: summary.memberCount });
await this.db.replaceGroupMembers(
summary.id,
summary.members.map((m) => ({ groupId: summary.id, userId: m.userId, role: m.role, joinedAt: m.joinedAt })),
);
const chain = await this.ensureSendChain(summary.id, summary.senderKeyEpoch);
await this.distributeSendChain(summary.id, chain, userIds);
await this.broadcastGroupInfo(summary.id, userIds);
this.notify();
}
async removeOrLeaveGroup(groupId: string, targetUserId: string): Promise<void> {
const stored = await this.session.get();
if (!stored) return;
const res = await this.api.request<{ groupId: string; senderKeyEpoch: number; memberCount: number }>(
'DELETE',
'/api/groups/' + encodeURIComponent(groupId) + '/members/' + encodeURIComponent(targetUserId),
);
if (targetUserId === stored.user.id) {
await this.db.removeGroupLocally(groupId);
this.notify();
return;
}
await this.syncGroup(groupId);
await this.db.deleteStaleGroupChains(groupId, res.senderKeyEpoch);
await this.ensureSendChain(groupId, res.senderKeyEpoch);
}
async updateGroupInfo(groupId: string, name: string, description = ''): Promise<void> {
const grp = await this.db.getGroup(groupId);
if (!grp) return;
await this.db.upsertGroup({ id: groupId, name: name.trim(), description: description.trim(), infoVersion: grp.infoVersion + 1 });
await this.broadcastGroupInfo(groupId);
this.notify();
}
async sendGroupPayload(groupId: string, payload: PlaintextPayload): Promise<void> {
const stored = await this.session.get();
if (!stored) throw new Error('Not signed in');
const myIdentity = await this.identity.getOrCreate();
const sodium = await this.getGroupSodium();
let grp = await this.db.getGroup(groupId);
if (!grp) {
await this.syncGroup(groupId);
grp = await this.db.getGroup(groupId);
}
if (!grp) throw new Error('Group not found');
const chain = await this.ensureSendChain(groupId, grp.senderKeyEpoch);
const clientId = uuidV4FromBytes(sodium.randombytes_buf(16));
const createdAt = new Date().toISOString();
const convId = groupConversationId(groupId);
const { nextChain, wirePayload } = encryptGroupPayloadWithSodium(sodium, {
identity: myIdentity,
groupId,
clientId,
chain,
payload,
});
const isCtrl = isControlPayload(payload);
if (!isCtrl) {
const summary = summarizeContent(payload);
await this.db.upsertConversation({
id: convId,
peerUserId: groupId,
peerName: grp.name,
peerEmail: '',
lastMessageText: summary,
lastMessageAt: createdAt,
});
await this.db.insertOptimisticMessage({
clientId,
conversationId: convId,
senderId: stored.user.id,
senderDeviceId: myIdentity.deviceId,
text: summary,
kind: payload.type,
payloadJson: JSON.stringify(payload),
status: 'sending',
createdAt,
isMine: 1,
expiresAt: computeExpiresAt(createdAt, payload.ttl),
});
this.notify();
}
if (!this.socket?.connected) await this.connect();
if (!this.socket?.connected) {
if (!isCtrl) await this.db.markMessageFailed(clientId);
this.notify();
return;
}
const ack = await new Promise<{ ok: true; data: { messageId: string; seq: number } } | { ok: false; error: string }>(
(resolve) => {
this.socket!.emit(
'message:sendGroup',
{ clientId, groupId, class: wireClassFor(payload), payload: wirePayload },
resolve,
);
},
);
if (!ack.ok) {
if (ack.error === 'epoch_changed') {
const refreshed = await this.syncGroup(groupId);
if (refreshed) {
await this.db.deleteStaleGroupChains(groupId, refreshed.senderKeyEpoch);
await this.ensureSendChain(groupId, refreshed.senderKeyEpoch);
}
}
if (!isCtrl) await this.db.markMessageFailed(clientId);
this.notify();
throw new Error(ack.error);
}
await this.db.saveGroupSendChain({
groupId,
epoch: nextChain.epoch,
chainIndex: nextChain.index,
chainKeyB64: bytesToBase64(nextChain.chainKey),
});
if (!isCtrl) {
await this.db.markMessageSent(clientId, ack.data.messageId, ack.data.seq);
}
this.notify();
}
private async handleIncomingGroupSignal(
m: WireMessage,
signal: GroupSignal,
myIdentity: DeviceIdentity,
myId: string,
previewsToRefresh: Set<string>,
): Promise<void> {
let grp = await this.db.getGroup(signal.groupId);
if (!grp) {
await this.syncGroup(signal.groupId);
grp = await this.db.getGroup(signal.groupId);
}
const senderRole = await this.db.getGroupMemberRole(signal.groupId, m.sender);
if (signal.type === 'groupinfo') {
if (!canAcceptGroupInfo({ senderRole, incoming: signal, currentVersion: grp?.infoVersion ?? 0 })) return;
await this.db.upsertGroup({
id: signal.groupId,
name: signal.name,
description: signal.description ?? '',
infoVersion: signal.version,
});
return;
}
if (!canAcceptSkd({ senderRole, skd: signal, knownEpoch: grp?.senderKeyEpoch ?? 0 })) return;
const devsRes = await this.api.request<{ devices: Array<TargetDevice & { userId: string }> }>(
'GET',
'/api/groups/' + encodeURIComponent(signal.groupId) + '/devices',
);
const senderDev = devsRes.devices.find((d) => d.deviceId === m.senderDevice && d.userId === m.sender);
if (!senderDev) return;
const sodium = await this.getGroupSodium();
const idOk = sodium.crypto_sign_verify_detached(
base64ToBytes(senderDev.identityKeySignature),
base64ToBytes(senderDev.identityKey),
base64ToBytes(senderDev.signingKey),
);
if (!idOk) return;
if (!verifySkdPayload(sodium, senderDev.signingKey, m.senderDevice, signal)) return;
await this.db.saveGroupRecvChain({
groupId: signal.groupId,
senderDeviceId: m.senderDevice,
epoch: signal.epoch,
nextIndex: signal.chainIndex,
chainKeyB64: signal.chainKey,
skippedJson: '{}',
});
const parked = await this.db.takeParkedGroupMessages(signal.groupId, m.senderDevice);
for (const p of parked) {
const wire: WireMessage = {
seq: p.seq,
messageId: p.messageId,
sender: p.senderId,
senderDevice: p.senderDeviceId,
conversationId: groupConversationId(p.groupId),
kind: 'group',
class: p.msgClass as WireMessage['class'],
clientId: p.clientId,
groupPayload: JSON.parse(p.payloadJson) as GroupPayload,
status: 'delivered',
createdAt: p.createdAt,
...(p.expiresAt ? { expiresAt: p.expiresAt } : {}),
};
await this.handleIncomingGroup(wire, myIdentity, myId, previewsToRefresh);
}
}
private async handleIncomingGroup(
m: WireMessage,
myIdentity: DeviceIdentity,
myId: string,
previewsToRefresh: Set<string>,
): Promise<boolean> {
if (!m.groupPayload) return false;
const groupId = m.conversationId.startsWith('g:') ? m.conversationId.slice(2) : m.conversationId;
if (m.senderDevice === myIdentity.deviceId) return false;
const chainRow = await this.db.getGroupRecvChain(groupId, m.senderDevice, m.groupPayload.senderKeyEpoch);
if (!chainRow) {
await this.db.parkGroupMessage({
clientId: m.clientId,
messageId: m.messageId,
seq: m.seq,
groupId,
senderId: m.sender,
senderDeviceId: m.senderDevice,
msgClass: m.class,
payloadJson: JSON.stringify(m.groupPayload),
createdAt: m.createdAt,
expiresAt: m.expiresAt ?? null,
});
return false;
}
const devsRes = await this.api.request<{ devices: Array<TargetDevice & { userId: string }> }>(
'GET',
'/api/groups/' + encodeURIComponent(groupId) + '/devices',
);
const senderDev = devsRes.devices.find((d) => d.deviceId === m.senderDevice && d.userId === m.sender);
if (!senderDev) return false;
const sodium = await this.getGroupSodium();
if (
!sodium.crypto_sign_verify_detached(
base64ToBytes(senderDev.identityKeySignature),
base64ToBytes(senderDev.identityKey),
base64ToBytes(senderDev.signingKey),
)
) {
return false;
}
const skippedObj = JSON.parse(chainRow.skippedJson || '{}') as Record<string, string>;
const skippedMap = new Map<number, Uint8Array>();
for (const [k, v] of Object.entries(skippedObj)) skippedMap.set(Number(k), base64ToBytes(v));
const currentChain: ReceiveChain = {
epoch: chainRow.epoch,
nextIndex: chainRow.nextIndex,
chainKey: base64ToBytes(chainRow.chainKeyB64),
skipped: skippedMap,
};
let decrypted: { nextChain: ReceiveChain; payload: PlaintextPayload };
try {
decrypted = decryptGroupPayloadWithSodium(sodium, {
groupId,
clientId: m.clientId,
senderDeviceId: m.senderDevice,
senderSigningKey: senderDev.signingKey,
chain: currentChain,
wirePayload: m.groupPayload,
});
} catch {
return false;
}
const nextSkipped: Record<string, string> = {};
for (const [k, v] of decrypted.nextChain.skipped.entries()) nextSkipped[String(k)] = bytesToBase64(v);
await this.db.saveGroupRecvChain({
groupId,
senderDeviceId: m.senderDevice,
epoch: decrypted.nextChain.epoch,
nextIndex: decrypted.nextChain.nextIndex,
chainKeyB64: bytesToBase64(decrypted.nextChain.chainKey),
skippedJson: JSON.stringify(nextSkipped),
});
const isMine = m.sender === myId;
const payload = decrypted.payload;
if (m.class === 'control' || isControlPayload(payload)) {
if (m.class === 'control' && isControlPayload(payload)) {
const senderRole = await this.db.getGroupMemberRole(groupId, m.sender);
const conv = await this.db.getConversation(m.conversationId);
const targetRow = payload.type === 'timer' ? null : await this.db.getMessage(payload.target);
const decision = decideGroupControl(payload, {
senderId: m.sender,
senderRole,
conversationId: m.conversationId,
createdAt: m.createdAt,
target: toControlTarget(targetRow),
timerUpdatedAt: conv?.timerUpdatedAt ?? null,
voteUpdatedAt: payload.type === 'poll_vote' ? await this.db.getPollVoteTs(payload.target, m.sender) : null,
});
if (decision.action !== 'ignore') {
await this.applyControl(m, payload, isMine, myId, previewsToRefresh);
}
}
return false;
}
const text = summarizeContent(payload);
const expiresAt = computeExpiresAt(m.createdAt, payload.ttl);
if (expiresAt && expiresAt <= new Date().toISOString()) return false;
const inserted = await this.db.upsertIncomingMessage({
clientId: m.clientId,
messageId: m.messageId,
seq: m.seq,
conversationId: m.conversationId,
senderId: m.sender,
senderDeviceId: m.senderDevice,
text,
kind: payload.type,
payloadJson: JSON.stringify(payload),
status: m.status,
createdAt: m.createdAt,
isMine: isMine ? 1 : 0,
expiresAt,
});
let removedByPending = false;
if (inserted) {
const applied = await this.applyPendingControls(m.clientId, m.conversationId, previewsToRefresh);
removedByPending = applied.deleted;
}
const grp = await this.db.getGroup(groupId);
const existingConv = await this.db.getConversation(m.conversationId);
const isCurrentlyOpen = this.activeConversationId === m.conversationId;
await this.db.upsertConversation({
id: m.conversationId,
peerUserId: groupId,
peerName: grp?.name ?? existingConv?.peerName ?? 'Encrypted Group',
peerEmail: '',
lastMessageText: text,
lastMessageAt: m.createdAt,
incrementUnread: inserted && !isMine && !isCurrentlyOpen && !removedByPending,
});
return shouldNotify({
isMine,
isNew: inserted && !removedByPending,
muted: existingConv?.muted === 1,
isOpenChat: isCurrentlyOpen,
appActive: AppState.currentState === 'active',
});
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
    const target = toControlTarget(targetRow);

    // A message this user removed locally must not make later controls wait forever.
    if (targetRow?.hidden) return;

    const decision = decideControl(control, {
      senderId: m.sender,
      conversationId: m.conversationId,
      createdAt: m.createdAt,
      target,
      timerUpdatedAt: conv?.timerUpdatedAt ?? null,
      voteUpdatedAt: control.type === 'poll_vote' ? await this.db.getPollVoteTs(control.target, m.sender) : null,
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
      case 'vote':
        await this.db.setPollVote(decision.target, m.sender, decision.choices, m.createdAt);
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

  // ------------------------------------------------------------------ polls (Phase 11a)

  /** Sends a new poll to a direct chat or a group (`conversationId` starts with `g:`). */
  async sendPoll(params: {
    conversationId: string;
    question: string;
    options: string[];
    multi: boolean;
  }): Promise<void> {
    const conv = await this.db.getConversation(params.conversationId);
    if (!conv) throw new Error('Chat not found');
    const parsed = payloadSchema.safeParse({
      v: 1,
      type: 'poll',
      question: params.question,
      options: params.options,
      multi: params.multi,
      ...(conv.disappearSeconds > 0 ? { ttl: conv.disappearSeconds } : {}),
    });
    if (!parsed.success || parsed.data.type !== 'poll') throw new Error('Invalid poll');
    if (params.conversationId.startsWith('g:')) {
      await this.sendGroupPayload(params.conversationId.slice(2), parsed.data);
      return;
    }
    await this.sendDirectPayload({
      conversationId: params.conversationId,
      peerUserId: conv.peerUserId,
      peerEmail: conv.peerEmail || undefined,
      peerName: conv.peerName,
      payload: parsed.data,
    });
  }

  /** `choices: []` withdraws my vote. Applied locally first, then queued like a reaction (works offline). */
  async voteOnPoll(conversationId: string, pollClientId: string, choices: number[]): Promise<void> {
    const stored = await this.session.get();
    const row = await this.db.getMessage(pollClientId);
    if (!stored || !row || row.hidden || row.deletedAt || row.kind !== 'poll' || row.conversationId !== conversationId) {
      throw new Error('This poll is no longer available');
    }
    const info = pollInfoOf(row.payloadJson);
    const normalized = normalizeChoices(choices);
    if (!info || !isValidVote(normalized, info)) throw new Error('Invalid vote');
    // Never go back in time against my own earlier vote (the device clock can be off).
    const existing = await this.db.getPollVoteTs(pollClientId, stored.user.id);
    const now = Date.now();
    const ts = new Date(existing && Date.parse(existing) >= now ? Date.parse(existing) + 1 : now).toISOString();
    await this.db.setPollVote(pollClientId, stored.user.id, normalized, ts);
    this.notify();
    await this.queueControl(conversationId, { v: 1, type: 'poll_vote', target: pollClientId, choices: normalized });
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
        display: effectiveDisplay(base),
        width: base.width,
        height: base.height,
        sizeHint: base.size,
      });
      return;
    }
    const payload: ContentPayload =
      base.type === 'location' ? { ...base, liveUntil: undefined, label: base.label === 'Live Location' ? 'Location' : base.label } : base;
    await this.sendContentPayload({ ...common, payload });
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

  // ---------------------------------------------------------------- Phase 10b: block / report

  private blockedIds = new Set<string>();
  private blockedLoaded = false;

  /** True while I have blocked this user. Reads the local copy (works offline). */
  async isBlocked(userId: string): Promise<boolean> {
    if (!this.blockedLoaded) {
      this.blockedIds = new Set(await this.db.getBlockedIds());
      this.blockedLoaded = true;
    }
    return this.blockedIds.has(userId);
  }

  /** Sign-out: the next account must not see this account's blocked ids. */
  resetBlockedCache(): void {
    this.blockedIds = new Set();
    this.blockedLoaded = false;
  }

  private async storeBlocked(ids: string[]): Promise<void> {
    this.blockedIds = new Set(ids);
    this.blockedLoaded = true;
    await this.db.setBlockedIds(ids);
    this.notify();
  }

  /** The server list is the source of truth: fetch it, keep a local copy. */
  async listBlockedUsers(): Promise<BlockedUser[]> {
    const res = await this.api.request<{ users: BlockedUser[] }>('GET', '/api/users/blocked');
    await this.storeBlocked(res.users.map((u) => u.id));
    return res.users;
  }

  async blockUser(userId: string): Promise<void> {
    await this.api.request<{ blocked: true }>('POST', `/api/users/${encodeURIComponent(userId)}/block`);
    await this.isBlocked(userId); // make sure the local set is loaded before adding to it
    await this.storeBlocked([...this.blockedIds, userId]);
  }

  async unblockUser(userId: string): Promise<void> {
    await this.api.request<{ blocked: false }>('DELETE', `/api/users/${encodeURIComponent(userId)}/block`);
    await this.isBlocked(userId);
    await this.storeBlocked([...this.blockedIds].filter((id) => id !== userId));
  }

  /** Sends reason + note (and evidence only if the caller passes some). Nothing is attached automatically. */
  async reportUser(userId: string, input: ReportUserInput): Promise<void> {
    await this.api.request<{ id: string }>('POST', `/api/users/${encodeURIComponent(userId)}/report`, input);
  }

  // ---------------------------------------------------------------- Phase 10: safety numbers

  /** Records the peer's key set (PROTOCOL.md section 11). Never throws: a send must not fail because of this. */
  private async observePeerDevices(peerUserId: string, devices: Array<{ identityKey: string }>): Promise<void> {
    try {
      const result = await this.db.observePeerKeys(peerUserId, keySetOf(devices), new Date().toISOString());
      if (result === 'changed') this.notify();
    } catch {
      // ignore
    }
  }

  /** Chat opened: refresh the peer's key set so a key change is noticed before the next message. */
  async refreshPeerKeys(peerUserId: string): Promise<boolean> {
    const res = await this.api.request<{ devices: Array<{ identityKey: string }> }>(
      'GET',
      `/api/users/${encodeURIComponent(peerUserId)}/devices`,
    );
    await this.observePeerDevices(peerUserId, res.devices);
    return showKeyChangeBanner(await this.db.getPeerKeys(peerUserId));
  }

  async hasKeyChangeBanner(peerUserId: string): Promise<boolean> {
    return showKeyChangeBanner(await this.db.getPeerKeys(peerUserId));
  }

  /** Verify screen: fetches both key sets, records the peer's, computes the 60-digit number and acknowledges a change. */
  async loadSafetyView(peerUserId: string): Promise<SafetyView> {
    const stored = await this.session.get();
    if (!stored) throw new Error('Not signed in');
    const [mine, theirs] = await Promise.all([
      this.api.request<{ devices: Array<{ identityKey: string }> }>('GET', `/api/users/${encodeURIComponent(stored.user.id)}/devices`),
      this.api.request<{ devices: Array<{ identityKey: string }> }>('GET', `/api/users/${encodeURIComponent(peerUserId)}/devices`),
    ]);
    if (theirs.devices.length === 0) throw new Error('recipient_no_devices');
    await this.observePeerDevices(peerUserId, theirs.devices);
    await this.db.acknowledgePeerKeyChange(peerUserId);
    const sodium = (await getSodium()) as unknown as { crypto_hash(d: Uint8Array): Uint8Array };
    const number = computeNumber(
      (d) => sodium.crypto_hash(d),
      { userId: stored.user.id, devices: mine.devices },
      { userId: peerUserId, devices: theirs.devices },
    );
    this.notify();
    return deriveSafetyView(await this.db.getPeerKeys(peerUserId), number);
  }

  /** Stores (or with `null` removes) the confirmed number. */
  async setPeerVerified(peerUserId: string, number: string | null): Promise<void> {
    await this.db.setPeerVerified(peerUserId, number, new Date().toISOString());
    this.notify();
  }

  async dismissKeyChange(peerUserId: string): Promise<void> {
    await this.db.acknowledgePeerKeyChange(peerUserId);
    this.notify();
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
    /** sticker / GIF look of an image (PROTOCOL.md section 25); needs `width` and `height` */
    display?: MediaDisplay | undefined;
    width?: number | undefined;
    height?: number | undefined;
    /** size of the file when the caller knows it, to refuse a bad sticker BEFORE the upload */
    sizeHint?: number | undefined;
  }): Promise<void> {
    const check = (size: number): void => {
      const problem = displayProblem({ display: params.display, mediaKind: params.mediaKind, mime: params.mime, size, width: params.width, height: params.height });
      if (problem) throw new Error(`Cannot send this as a sticker or GIF: ${problem}`);
    };
    check(params.sizeHint ?? 0);
    // The chat's timer also bounds the lifetime of the encrypted blob on the server (PROTOCOL.md section 8).
    const chat = await this.db.getConversation(params.conversationId);
    const desc = await encryptAndUploadMedia({
      session: this.session,
      target: mediaTargetFor(params.conversationId, params.peerUserId),
      expiresInSeconds: chat && chat.disappearSeconds > 0 ? chat.disappearSeconds : undefined,
      localUri: params.localUri,
      mediaKind: params.mediaKind,
      mime: params.mime,
      name: params.name,
      durationMs: params.durationMs,
    });
    check(desc.size);
    await this.sendContentPayload({
      conversationId: params.conversationId,
      peerUserId: params.peerUserId,
      peerEmail: params.peerEmail,
      peerName: params.peerName,
      payload: {
        v: 1,
        type: 'media',
        ...desc,
        // a sticker or GIF carries no caption
        ...(params.display ? { display: params.display, width: params.width, height: params.height } : { caption: params.caption }),
        ...(params.forwarded ? { forwarded: true as const } : {}),
        ...(params.replyTo ? { replyTo: params.replyTo } : {}),
      },
    });
  }

  /**
   * Sends a content payload (media, contact, location, ...) to any chat. A group chat goes through the group channel
   * (PROTOCOL.md section 19), a 1:1 chat through the per-device envelopes (section 3). The chat's disappearing timer
   * is stamped into the payload either way.
   */
  async sendContentPayload(params: {
    conversationId: string;
    peerUserId: string;
    peerEmail?: string;
    peerName: string;
    payload: ContentPayload;
  }): Promise<void> {
    if (!isGroupConversationId(params.conversationId)) {
      await this.sendDirectPayload(params);
      return;
    }
    const conv = await this.db.getConversation(params.conversationId);
    const payload: ContentPayload =
      params.payload.ttl === undefined && conv && conv.disappearSeconds > 0
        ? { ...params.payload, ttl: conv.disappearSeconds }
        : params.payload;
    await this.sendGroupPayload(params.conversationId.slice(2), payload);
  }

  // ---------------------------------------------------------------- Phase 11b: scheduled messages (PROTOCOL.md section 24.1)

  /** Scheduled messages of this phone, soonest first (one chat when `conversationId` is given). */
  async listScheduled(conversationId?: string): Promise<ScheduledRow[]> {
    return this.db.listScheduled(conversationId);
  }

  /** Same list with the chat's name, for the "Scheduled messages" screen. */
  async listScheduledWithNames(): Promise<Array<ScheduledRow & { chatName: string }>> {
    const rows = await this.db.listScheduled();
    const out: Array<ScheduledRow & { chatName: string }> = [];
    for (const r of rows) {
      const conv = await this.db.getConversation(r.conversationId);
      out.push({ ...r, chatName: conv?.peerName || 'Chat' });
    }
    return out;
  }

  /** The chat's disappearing timer is stamped into the payload, like for a normal send. */
  private async stampTimer(conversationId: string, payload: ContentPayload): Promise<ContentPayload> {
    if (payload.ttl !== undefined) return payload;
    const conv = await this.db.getConversation(conversationId);
    return conv && conv.disappearSeconds > 0 ? { ...payload, ttl: conv.disappearSeconds } : payload;
  }

  /**
   * Encrypts like a normal send and hands the ciphertext to the server for release at `scheduledFor`.
   * The group chain position is spent BEFORE the request (section 24.1), also when the request fails.
   */
  private async submitSchedule(
    method: 'POST' | 'PUT',
    params: {
      clientId: string;
      conversationId: string;
      peerUserId: string;
      peerEmail?: string;
      payload: ContentPayload;
      scheduledFor: string;
    },
  ): Promise<ScheduledItem> {
    const wireClass = wireClassFor(params.payload);
    if (wireClass === 'control') throw new Error('Only content can be scheduled');
    const myIdentity = await this.identity.getOrCreate();
    const common = {
      clientId: params.clientId,
      class: wireClass,
      scheduledFor: params.scheduledFor,
      ...(params.payload.ttl ? { expiresInSeconds: params.payload.ttl } : {}),
    };
    let body: unknown;
    if (isGroupConversationId(params.conversationId)) {
      const groupId = params.conversationId.slice(2);
      let grp = await this.db.getGroup(groupId);
      if (!grp) {
        await this.syncGroup(groupId);
        grp = await this.db.getGroup(groupId);
      }
      if (!grp) throw new Error('Group not found');
      const sodium = await this.getGroupSodium();
      const chain = await this.ensureSendChain(groupId, grp.senderKeyEpoch);
      const { nextChain, wirePayload } = encryptGroupPayloadWithSodium(sodium, {
        identity: myIdentity,
        groupId,
        clientId: params.clientId,
        chain,
        payload: params.payload,
      });
      await this.db.saveGroupSendChain({
        groupId,
        epoch: nextChain.epoch,
        chainIndex: nextChain.index,
        chainKeyB64: bytesToBase64(nextChain.chainKey),
      });
      body = { kind: 'group', groupId, payload: wirePayload, ...common };
    } else {
      const envelopes = await this.buildDirectEnvelopes({
        clientId: params.clientId,
        peerUserId: params.peerUserId,
        peerEmail: params.peerEmail,
        payload: params.payload,
        myIdentity,
        useV2: false, // scheduled 1:1 messages stay v1 (PROTOCOL.md 26.6)
      });
      body = { kind: 'direct', to: params.peerUserId, envelopes, ...common };
    }
    const path = method === 'POST' ? '/api/scheduled' : '/api/scheduled/' + encodeURIComponent(params.clientId);
    return this.api.request<ScheduledItem>(method, path, body);
  }

  /** Schedules a text/media/contact/location/poll message. Needs a connection. Returns the clientId. */
  async scheduleContent(params: {
    conversationId: string;
    peerUserId: string;
    peerEmail?: string;
    peerName: string;
    payload: ContentPayload;
    scheduledFor: Date;
  }): Promise<string> {
    const stored = await this.session.get();
    if (!stored) throw new Error('Not signed in');
    const windowError = checkScheduleWindow(new Date(), params.scheduledFor);
    if (windowError) throw new Error(scheduleWindowMessage(windowError));
    const check = payloadSchema.safeParse(params.payload);
    if (!check.success || isControlPayload(check.data)) throw new Error('This message is not valid');
    const conv = await this.db.getConversation(params.conversationId);
    if (!conv) throw new Error('Chat not found');
    const isGroup = isGroupConversationId(params.conversationId);
    if (!isGroup && (await this.isBlocked(params.peerUserId))) throw new Error('peer_blocked');

    const payload = await this.stampTimer(params.conversationId, params.payload);
    const sodium = await getSodium();
    const clientId = uuidV4FromBytes(sodium.randombytes_buf(16));
    const scheduledFor = params.scheduledFor.toISOString();
    await this.db.insertScheduled({
      clientId,
      conversationId: params.conversationId,
      kind: isGroup ? 'group' : 'direct',
      payloadJson: JSON.stringify(payload),
      scheduledFor,
      createdAt: new Date().toISOString(),
    });
    try {
      await this.submitSchedule('POST', {
        clientId,
        conversationId: params.conversationId,
        peerUserId: params.peerUserId,
        peerEmail: params.peerEmail,
        payload,
        scheduledFor,
      });
    } catch (err) {
      await this.db.deleteScheduled(clientId);
      throw err;
    }
    this.notify();
    return clientId;
  }

  /**
   * New time and/or content for a scheduled message. A pending one is replaced on the server (same clientId). A failed one
   * cannot be edited there, so it is scheduled again as a NEW message and the failed row is removed. Returns the clientId
   * that now holds the message.
   */
  async rescheduleMessage(clientId: string, change: { scheduledFor?: Date; payload?: ContentPayload }): Promise<string> {
    const row = await this.db.getScheduled(clientId);
    if (!row) throw new Error('Scheduled message not found');
    const conv = await this.db.getConversation(row.conversationId);
    if (!conv) throw new Error('Chat not found');
    const when = change.scheduledFor ?? new Date(row.scheduledFor);
    const windowError = checkScheduleWindow(new Date(), when);
    if (windowError) throw new Error(scheduleWindowMessage(windowError));

    let payload: ContentPayload;
    if (change.payload) {
      payload = await this.stampTimer(row.conversationId, change.payload);
    } else {
      const parsed = payloadSchema.safeParse(JSON.parse(row.payloadJson));
      if (!parsed.success || isControlPayload(parsed.data)) throw new Error('Scheduled message is damaged');
      payload = parsed.data;
    }

    if (row.status === 'failed') {
      const newId = await this.scheduleContent({
        conversationId: row.conversationId,
        peerUserId: conv.peerUserId,
        peerEmail: conv.peerEmail || undefined,
        peerName: conv.peerName,
        payload,
        scheduledFor: when,
      });
      await this.db.deleteScheduled(clientId);
      this.notify();
      return newId;
    }

    const scheduledFor = when.toISOString();
    try {
      await this.submitSchedule('PUT', {
        clientId,
        conversationId: row.conversationId,
        peerUserId: conv.peerUserId,
        peerEmail: conv.peerEmail || undefined,
        payload,
        scheduledFor,
      });
    } catch (err) {
      // 409 not_pending: it was sent or failed while we were away. Learn the real state before the user retries.
      if (err instanceof ApiError && err.status === 409) await this.reconcileScheduled().catch(() => undefined);
      throw err;
    }
    await this.db.updateScheduled(clientId, { payloadJson: JSON.stringify(payload), scheduledFor });
    this.notify();
    return clientId;
  }

  /** Cancels a scheduled message (or removes a failed one). A message that was already sent turns into a normal sent message. */
  async cancelScheduledMessage(clientId: string): Promise<void> {
    const row = await this.db.getScheduled(clientId);
    if (!row) return;
    if (row.status === 'pending') {
      try {
        await this.api.request<ScheduledItem>('DELETE', '/api/scheduled/' + encodeURIComponent(clientId));
      } catch (err) {
        if (err instanceof ApiError && err.code === 'already_sent') {
          await this.applyScheduleOutcome(clientId, { status: 'sent' });
          return;
        }
        if (!(err instanceof ApiError && err.status === 404)) throw err;
      }
    }
    await this.db.deleteScheduled(clientId);
    this.notify();
  }

  /** Asks the server for the state of every scheduled message and applies it. Runs after each (re)connect and sync. */
  async reconcileScheduled(): Promise<void> {
    const local = await this.db.listScheduled();
    if (local.length === 0) return;
    let items: ScheduledItem[];
    try {
      items = (await this.api.request<{ items: ScheduledItem[] }>('GET', '/api/scheduled')).items;
    } catch {
      return;
    }
    const byId = new Map(items.map((i) => [i.clientId, i]));
    const staleBefore = Date.now() - 8 * 86_400_000;
    for (const row of local) {
      const item = byId.get(row.clientId);
      if (item) {
        await this.applyScheduleOutcome(row.clientId, item);
      } else if (Date.parse(row.scheduledFor) < staleBefore) {
        // the server forgot it (finished items are deleted after 7 days): nothing left to wait for
        await this.db.deleteScheduled(row.clientId);
        this.notify();
      }
    }
  }

  private async applyScheduleOutcome(
    clientId: string,
    server: { status: ServerScheduleStatus; failureReason?: string; sentAt?: string },
  ): Promise<void> {
    const row = await this.db.getScheduled(clientId);
    if (!row) return;
    const action = decideScheduleOutcome(server);
    if (action.type === 'keep') return;
    if (action.type === 'delete') {
      await this.db.deleteScheduled(clientId);
    } else if (action.type === 'fail') {
      await this.db.markScheduledFailed(clientId, action.reason);
    } else {
      await this.materializeScheduled(row, sentTimeFor(action, new Date().toISOString()));
    }
    this.notify();
  }

  /** A sent scheduled message becomes an ordinary sent message of its chat (same clientId), then the scheduled row goes. */
  private async materializeScheduled(row: ScheduledRow, createdAt: string): Promise<void> {
    const stored = await this.session.get();
    if (!stored) return;
    const parsed = payloadSchema.safeParse(JSON.parse(row.payloadJson));
    if (!parsed.success || isControlPayload(parsed.data)) {
      await this.db.deleteScheduled(row.clientId);
      return;
    }
    const payload = parsed.data;
    const myIdentity = await this.identity.getOrCreate();
    const summary = summarizeContent(payload);
    await this.db.insertOptimisticMessage({
      clientId: row.clientId,
      conversationId: row.conversationId,
      senderId: stored.user.id,
      senderDeviceId: myIdentity.deviceId,
      text: summary,
      kind: payload.type,
      payloadJson: row.payloadJson,
      status: 'sent',
      createdAt,
      isMine: 1,
      expiresAt: computeExpiresAt(createdAt, payload.ttl),
    });
    const conv = await this.db.getConversation(row.conversationId);
    if (conv && (!conv.lastMessageAt || conv.lastMessageAt < createdAt)) {
      await this.db.upsertConversation({
        id: conv.id,
        peerUserId: conv.peerUserId,
        peerName: conv.peerName,
        peerEmail: conv.peerEmail,
        lastMessageText: summary,
        lastMessageAt: createdAt,
      });
    }
    await this.db.deleteScheduled(row.clientId);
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
    // The server would not stop this message, so the app does (PROTOCOL.md section 21).
    if (await this.isBlocked(params.peerUserId)) throw new Error('peer_blocked');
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

  /**
   * Downgrade protection (PROTOCOL.md 26.6). Remembers which devices were listed WITH a signed prekey; a device that is
   * later listed without one is refused (scheduled messages are v1 anyway and are not blocked).
   */
  private async guardPrekeyDowngrade(targets: ReadonlyArray<{ deviceId: string; signedPrekey?: unknown }>, scheduled: boolean): Promise<void> {
    const seen = await this.db.getPrekeySeen();
    const res = checkPrekeyDowngrade(seen, targets);
    if (res.seen.length !== seen.length) await this.db.setPrekeySeen(res.seen);
    if (res.offenders.length > 0 && !scheduled) {
      throw new Error('Not sent: a device of this chat stopped using the newer encryption. This can mean the server is tampering with keys. Check the safety number.');
    }
  }

  /**
   * One envelope per device of the recipient and per OTHER device of the sender (PROTOCOL.md section 3).
   * Shared by the normal send and by scheduling (section 24.1).
   */
  private async buildDirectEnvelopes(params: {
    clientId: string;
    peerUserId: string;
    peerEmail?: string;
    payload: PlaintextPayload;
    myIdentity: DeviceIdentity;
    /** false for scheduled messages: identity-key envelopes only (PROTOCOL.md 26.6) */
    useV2?: boolean;
  }) {
    const targets: TargetDevice[] = [];
    if (params.peerEmail) {
      const lookup = await this.lookupUserByEmail(params.peerEmail);
      targets.push(...lookup.devices);
      await this.observePeerDevices(params.peerUserId, lookup.devices);
    } else {
      const peerDevices = await this.api.request<{ devices: TargetDevice[] }>(
        'GET',
        `/api/users/${encodeURIComponent(params.peerUserId)}/devices`,
      );
      targets.push(...peerDevices.devices);
      await this.observePeerDevices(params.peerUserId, peerDevices.devices);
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
          ...(d.signedPrekey ? { signedPrekey: d.signedPrekey } : {}),
        });
      }
    }

    await this.guardPrekeyDowngrade(targets, params.useV2 === false);
    const envelopes = await encryptEnvelopes({
      senderIdentity: params.myIdentity,
      recipients: targets,
      clientId: params.clientId,
      payload: params.payload,
      ...(params.useV2 === false ? { useV2: false } : {}),
    });
    return envelopes;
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

    const envelopes = await this.buildDirectEnvelopes(params);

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
      if ((ack.error === 'device_set_changed' || ack.error === 'prekey_stale') && params.attempt < 2) {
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


