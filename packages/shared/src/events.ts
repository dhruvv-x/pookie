import type { DeliveryStatus, MessageClass, MessageKind, ScheduleStatus } from './constants';
import type { Envelope, GroupPayload } from './schemas';

/** What the server returns for one inbox entry. Same shape in sync + live push. */
export interface WireMessage {
  /** per-user inbox cursor (monotonic, server assigned) */
  seq: number;
  /** logical id shared by every copy of the message */
  messageId: string;
  sender: string;
  senderDevice: string;
  conversationId: string;
  kind: MessageKind;
  class: MessageClass;
  clientId: string;
  /** direct: only the envelopes addressed to the receiving user's devices */
  envelopes?: Envelope[];
  /** group: single sender-key ciphertext */
  groupPayload?: GroupPayload;
  status: DeliveryStatus;
  createdAt: string;
  expiresAt?: string;
}

export type Ack<T = unknown> = { ok: true; data: T } | { ok: false; error: string };

export interface ClientToServerEvents {
  'message:sendDirect': (payload: unknown, ack: (r: Ack<{ messageId: string; seq: number }>) => void) => void;
  'message:sendGroup': (payload: unknown, ack: (r: Ack<{ messageId: string; seq: number }>) => void) => void;
  /** recipient DEVICE confirms it stored the messages (-> "delivered") */
  'message:delivered': (payload: unknown) => void;
  'message:read': (payload: unknown) => void;
  'sync:request': (payload: unknown, ack: (r: Ack<{ messages: WireMessage[]; hasMore: boolean }>) => void) => void;
  typing: (payload: unknown) => void;
}

export interface ServerToClientEvents {
  'message:new': (m: WireMessage) => void;
  'message:status': (p: { messageId: string; clientId: string; status: DeliveryStatus; by: string }) => void;
  typing: (p: { from: string; isTyping: boolean }) => void;
  /** only emitted for users who share a chat with you and allow it */
  'presence:update': (p: { userId: string; online: boolean; lastSeen?: string }) => void;
  'group:changed': (p: {
    groupId: string;
    epoch: number;
    change: 'created' | 'member_added' | 'member_removed' | 'role_changed' | 'owner_transferred';
  }) => void;
  /** a scheduled message of yours was sent, failed or cancelled (PROTOCOL.md section 24) */
  'schedule:update': (p: { clientId: string; status: ScheduleStatus; failureReason?: string }) => void;
  'session:revoked': (p: { reason: 'logout' | 'logout_all' | 'token_reuse' }) => void;
}
