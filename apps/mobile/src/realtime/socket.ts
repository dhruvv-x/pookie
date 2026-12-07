import { encryptAndUploadMedia, downloadAndDecryptMedia, type EncryptedMediaDescriptor } from '../media/mediaCrypto';
import type { PlaintextPayload } from '../auth/messageCrypto';
﻿import { io, type Socket } from 'socket.io-client';
import type {
  ClientToServerEvents,
  DeviceInfo,
  LookupResponse,
  PrivacyLevel,
  ServerToClientEvents,
  WireMessage,
} from '@pookie/shared';
import type { ApiClient } from '../api/client';
import { uuidV4FromBytes, type DeviceIdentity } from '../auth/deviceCrypto';
import type { DeviceIdentityStore } from '../auth/deviceIdentityStore';
import { decryptEnvelope, encryptEnvelopes, type TargetDevice } from '../auth/messageCrypto';
import type { SessionManager } from '../auth/session';
import { getSodium } from '../auth/sodium';
import type { LocalDatabase } from '../db/database';
import { config } from '../lib/config';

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


function summarizePayload(p: PlaintextPayload): string {
  switch (p.type) {
    case 'text':
      return p.text;
    case 'media':
      if (p.mediaKind === 'image') return p.caption ? `?? ${p.caption}` : '?? Photo';
      if (p.mediaKind === 'video') return p.caption ? `?? ${p.caption}` : '?? Video';
      if (p.mediaKind === 'audio') return '?? Voice note';
      return `?? ${p.name}`;
    case 'contact':
      return `?? Contact: ${p.name}`;
    case 'location':
      return p.liveUntil ? '?? Live location' : `?? ${p.label || 'Location'}`;
  }
}

export class ChatService {
  private socket: TypedSocket | null = null;
  private listeners = new Set<() => void>();
  private typingUsers = new Map<string, ReturnType<typeof setTimeout>>();
  private presenceMap = new Map<string, PeerPresence>();
  private activeConversationId: string | null = null;
  private flushingOutbox = false;
  private readReceiptsEnabled = true;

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
        } catch {}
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
  }

  disconnect(): void {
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
            ? (JSON.parse(msg.payloadJson) as PlaintextPayload)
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
    } finally {
      this.flushingOutbox = false;
    }
  }

  async retryMessage(clientId: string): Promise<void> {
    await this.db.markMessageSending(clientId);
    this.notify();
    await this.flushOutbox();
  }

  async syncNow(): Promise<void> {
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
  }

  private async handleIncoming(messages: WireMessage[]): Promise<void> {
    const stored = await this.session.get();
    if (!stored) return;
    const myIdentity = await this.identity.getOrCreate();
    const me = stored.user;

    const deliveredSeqs: number[] = [];
    let maxSeq = 0;

    for (const m of messages) {
      if (m.seq > maxSeq) maxSeq = m.seq;
      const env = m.envelopes?.find((e) => e.deviceId === myIdentity.deviceId);
      if (!env) continue;

      let text = '[Encrypted message]';
      let kind = 'text';
      let payloadJson: string | null = null;
      try {
        const payload = await decryptEnvelope({
          myIdentity,
          senderDeviceId: m.senderDevice,
          clientId: m.clientId,
          envelope: env,
        });
        text = summarizePayload(payload);
        kind = payload.type;
        payloadJson = JSON.stringify(payload);
      } catch {
        text = '[Unable to decrypt message]';
      }

      const isMine = m.sender === me.id ? 1 : 0;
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
        isMine,
      });

      const existingConv = await this.db.getConversation(m.conversationId);
      const peerUserId = isMine ? existingConv?.peerUserId ?? m.sender : m.sender;
      const isCurrentlyOpen = this.activeConversationId === m.conversationId;

      await this.db.upsertConversation({
        id: m.conversationId,
        peerUserId,
        peerName: existingConv?.peerName ?? 'New Contact',
        peerEmail: existingConv?.peerEmail ?? '',
        lastMessageText: text,
        lastMessageAt: m.createdAt,
        incrementUnread: inserted && !isMine && !isCurrentlyOpen,
      });

      if (!isMine) {
        deliveredSeqs.push(m.seq);
        if (isCurrentlyOpen && this.readReceiptsEnabled) {
          this.socket?.emit('message:read', { conversationId: m.conversationId, upToSeq: m.seq });
        }
      }
    }

    if (maxSeq > 0) await this.db.setLastSeq(maxSeq);
    if (deliveredSeqs.length > 0 && this.socket?.connected) {
      this.socket.emit('message:delivered', { seqs: deliveredSeqs });
    }
    this.notify();
  }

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
}): Promise<void> {
const trimmed = params.text.trim();
if (!trimmed) return;
const stored = await this.session.get();
if (!stored) throw new Error('Not signed in');
const myIdentity = await this.identity.getOrCreate();
const sodium = await getSodium();
const clientId = uuidV4FromBytes(sodium.randombytes_buf(16));
const createdAt = new Date().toISOString();
await this.db.upsertConversation({
id: params.conversationId,
peerUserId: params.peerUserId,
peerName: params.peerName,
peerEmail: params.peerEmail,
lastMessageText: trimmed,
lastMessageAt: createdAt,
});
await this.db.insertOptimisticMessage({
clientId,
conversationId: params.conversationId,
senderId: stored.user.id,
senderDeviceId: myIdentity.deviceId,
text: trimmed,
status: 'sending',
createdAt,
isMine: 1,
});
this.notify();
try {
await this.transmitDirect({
clientId,
peerUserId: params.peerUserId,
peerEmail: params.peerEmail,
text: trimmed,
myIdentity,
attempt: 1,
});
} catch {
await this.db.markMessageFailed(clientId);
this.notify();
}
}
private async transmitDirect(params: {
clientId: string;
peerUserId: string;
peerEmail?: string;
text: string;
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
payload: { v: 1, type: 'text', text: params.text },
});
const ack = await new Promise<{ ok: true; data: { messageId: string; seq: number } } | { ok: false; error: string }>(
(resolve) => {
this.socket!.emit(
'message:sendDirect',
{ clientId: params.clientId, to: params.peerUserId, class: 'text', envelopes },
resolve,
);
},
);
if (!ack.ok) {
if (ack.error === 'device_set_changed' && params.attempt < 2) {
return this.transmitDirect({ ...params, attempt: params.attempt + 1 });
}
throw new Error(ack.error);
}
await this.db.markMessageSent(params.clientId, ack.data.messageId, ack.data.seq);
if (ack.data.seq > 0) await this.db.setLastSeq(ack.data.seq);
this.notify();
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
      payload: { v: 1, type: 'media', ...desc, caption: params.caption },
    });
  }

  async sendDirectPayload(params: {
    conversationId: string;
    peerUserId: string;
    peerEmail?: string;
    peerName: string;
    payload: PlaintextPayload;
  }): Promise<void> {
    const stored = await this.session.get();
    if (!stored) throw new Error('Not signed in');
    const myIdentity = await this.identity.getOrCreate();

    const sodium = await getSodium();
    const clientId = uuidV4FromBytes(sodium.randombytes_buf(16));
    const createdAt = new Date().toISOString();
    const summary = summarizePayload(params.payload);
    const payloadJson = JSON.stringify(params.payload);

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
      kind: params.payload.type,
      payloadJson,
      status: 'sending',
      createdAt,
      isMine: 1,
    });
    this.notify();

    try {
      await this.transmitDirectPayload({
        clientId,
        peerUserId: params.peerUserId,
        peerEmail: params.peerEmail,
        payload: params.payload,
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

    const wireClass = params.payload.type === 'media' ? 'media' : 'text';
    const ack = await new Promise<{ ok: true; data: { messageId: string; seq: number } } | { ok: false; error: string }>(
      (resolve) => {
        this.socket!.emit(
          'message:sendDirect',
          { clientId: params.clientId, to: params.peerUserId, class: wireClass, envelopes },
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
