import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  ackDeliveredSchema,
  directConversationId,
  groupConversationId,
  isPrekeyAccepted,
  sendGroupMessageSchema,
  markReadSchema,
  sendDirectMessageSchema,
  syncRequestSchema,
  typingSchema,
} from '@pookie/shared';
import type { WireMessage } from '@pookie/shared';
import type { Notifier } from '../realtime/notifier';
import type { PushSender } from './push';
import type { DeviceStore, GroupStore, MessageStore, StatusChange, UserStore } from '../stores/types';
import { AppError, badRequest } from '../utils/errors';
import type { AuthContext } from './authn';

export interface MessagingDeps {
  messages: MessageStore;
  groups?: GroupStore;
  devices: DeviceStore;
  users: UserStore;
  notifier: Notifier;
  /** Optional data-only wake-up push (Phase 6). Never carries content. */
  push?: PushSender;
  retentionDays: number;
  now?: () => Date;
}

const clock = (d: MessagingDeps): Date => (d.now ? d.now() : new Date());
/** All envelopes of one message together (the socket buffer limit is the hard cap, this is the clear error). */
const MAX_TOTAL_CIPHERTEXT = 3_500_000;

function parse<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const r = schema.safeParse(raw);
  if (!r.success) throw badRequest('Invalid payload');
  return r.data;
}

export interface SendResult {
  messageId: string;
  /** seq of the copy in the SENDER's own inbox; 0 when the sender has no other device (no own copy). */
  seq: number;
}

/**
 * 1:1 send. The sender encrypted one envelope per target device (all active devices of the recipient
 * plus all OTHER active devices of the sender). The server only checks that the envelope set is exactly
 * that set, then fans out one inbox entry per receiving user. Idempotent on (sender, clientId).
 */
export async function sendDirect(deps: MessagingDeps, ctx: AuthContext, raw: unknown): Promise<SendResult> {
  const msg = parse(sendDirectMessageSchema, raw);
  if (msg.to === ctx.userId) throw badRequest('Cannot message yourself');

  const total = msg.envelopes.reduce((n, e) => n + e.ciphertext.length, 0);
  if (total > MAX_TOTAL_CIPHERTEXT) throw new AppError(413, 'Message too large', 'too_large');

  const sender = await deps.devices.findActiveById(ctx.deviceDbId);
  if (!sender || sender.userId !== ctx.userId) throw new AppError(401, 'Session ended', 'session_revoked');

  const recipient = await deps.users.findById(msg.to);
  if (!recipient) throw new AppError(404, 'Recipient not found', 'recipient_not_found');

  const [recipientDevices, senderDevices] = await Promise.all([
    deps.devices.listActive(msg.to),
    deps.devices.listActive(ctx.userId),
  ]);
  const toRecipient = new Set(recipientDevices.map((d) => d.deviceId));
  const toOwn = new Set(senderDevices.filter((d) => d.deviceId !== sender.deviceId).map((d) => d.deviceId));
  if (toRecipient.size === 0) throw new AppError(409, 'Recipient has no active device', 'recipient_no_devices');

  // Envelope set must be EXACTLY the current device set: no duplicates, no unknown, none missing.
  const seen = new Set<string>();
  for (const e of msg.envelopes) {
    if (seen.has(e.deviceId)) throw badRequest('Duplicate envelope');
    seen.add(e.deviceId);
    if (!toRecipient.has(e.deviceId) && !toOwn.has(e.deviceId)) {
      throw new AppError(409, 'Unknown or revoked device', 'device_set_changed');
    }
  }
  for (const id of [...toRecipient, ...toOwn]) {
    if (!seen.has(id)) throw new AppError(409, 'A device has no envelope', 'device_set_changed');
  }

  // Phase 13 (docs/PROTOCOL.md section 26.4): an envelope that names a prekey must name one the device still accepts.
  const byUuid = new Map([...recipientDevices, ...senderDevices].map((d) => [d.deviceId, d] as const));
  const nowForPrekeys = clock(deps);
  for (const e of msg.envelopes) {
    if (e.prekeyId === undefined) continue;
    const target = byUuid.get(e.deviceId);
    if (!target || !isPrekeyAccepted(target, e.prekeyId, nowForPrekeys)) {
      throw new AppError(409, 'Prekey is no longer accepted', 'prekey_stale');
    }
  }

  // Blocked: the sender must not be able to tell, so it looks like a normal send.
  if (await deps.messages.isBlocked(msg.to, ctx.userId)) {
    return { messageId: randomUUID(), seq: 0 };
  }

  const now = clock(deps);
  const retentionMs = deps.retentionDays * 86_400_000;
  const ttlMs = msg.expiresInSeconds ? Math.min(retentionMs, msg.expiresInSeconds * 1000) : retentionMs;
  const expiresAt = new Date(now.getTime() + ttlMs);
  const conversationId = directConversationId(ctx.userId, msg.to);
  const base = {
    sender: ctx.userId,
    senderDevice: sender.deviceId,
    conversationId,
    class: msg.class,
    clientId: msg.clientId,
    expiresAt,
  };

  // Recipient copy first; its messageId wins on a retry so every copy keeps one logical id.
  const theirs = await deps.messages.addCopy({
    ...base,
    owner: msg.to,
    messageId: randomUUID(),
    envelopes: msg.envelopes.filter((e) => toRecipient.has(e.deviceId)),
  });
  const messageId = theirs.message.messageId;

  let mine: { message: WireMessage; created: boolean } | undefined;
  const ownEnvelopes = msg.envelopes.filter((e) => toOwn.has(e.deviceId));
  if (ownEnvelopes.length > 0) {
    mine = await deps.messages.addCopy({ ...base, owner: ctx.userId, messageId, envelopes: ownEnvelopes });
  }

  // Push live only what was newly stored; a retried send must not notify twice.
  if (theirs.created) deps.notifier.newMessage(msg.to, theirs.message);
  if (mine?.created) deps.notifier.newMessage(ctx.userId, mine.message, ctx.deviceDbId);
  // Wake sleeping devices. The push is the same for every message: no text, no sender, no conversation.
  if (theirs.created) deps.push?.wake(msg.to);
  if (mine?.created) deps.push?.wake(ctx.userId, ctx.deviceDbId);

  return { messageId, seq: mine?.message.seq ?? 0 };
}

export async function syncMessages(
  deps: MessagingDeps,
  ctx: AuthContext,
  raw: unknown,
): Promise<{ messages: WireMessage[]; hasMore: boolean }> {
  const { afterSeq, limit } = parse(syncRequestSchema, raw);
  const rows = await deps.messages.listAfter(ctx.userId, afterSeq, limit + 1);
  return { messages: rows.slice(0, limit), hasMore: rows.length > limit };
}

function tellSenders(deps: MessagingDeps, by: string, changes: StatusChange[]): void {
  for (const c of changes) {
    deps.notifier.status(c.sender, { messageId: c.messageId, clientId: c.clientId, status: c.status, by });
  }
}

/** A device confirms it durably stored these inbox entries. */
export async function ackDelivered(deps: MessagingDeps, ctx: AuthContext, raw: unknown): Promise<void> {
  const { seqs } = parse(ackDeliveredSchema, raw);
  tellSenders(deps, ctx.userId, await deps.messages.markDelivered(ctx.userId, seqs, clock(deps)));
}

/** The user read a conversation up to `upToSeq`. (Privacy toggle for read receipts: Phase 4.) */
export async function markRead(deps: MessagingDeps, ctx: AuthContext, raw: unknown): Promise<void> {
  const { conversationId, upToSeq } = parse(markReadSchema, raw);
  tellSenders(deps, ctx.userId, await deps.messages.markRead(ctx.userId, conversationId, upToSeq, clock(deps)));
}

/** Ephemeral: never stored. Dropped silently when the recipient blocked the sender. */
export async function sendTyping(deps: MessagingDeps, ctx: AuthContext, raw: unknown): Promise<void> {
  const { to, isTyping } = parse(typingSchema, raw);
  if (to === ctx.userId) return;
  if (await deps.messages.isBlocked(to, ctx.userId)) return;
  deps.notifier.typing(to, { from: ctx.userId, isTyping });
}

export async function sendGroup(deps: MessagingDeps, ctx: AuthContext, raw: unknown): Promise<SendResult> {
if (!deps.groups) throw new AppError(500, 'Group store unavailable', 'internal');
const msg = parse(sendGroupMessageSchema, raw);
if (msg.payload.ciphertext.length > MAX_TOTAL_CIPHERTEXT) {
throw new AppError(413, 'Message too large', 'too_large');
}
const sender = await deps.devices.findActiveById(ctx.deviceDbId);
if (!sender || sender.userId !== ctx.userId) throw new AppError(401, 'Session ended', 'session_revoked');
const group = await deps.groups.findById(msg.groupId);
if (!group) throw new AppError(404, 'Group not found', 'group_not_found');
const members = await deps.groups.listActiveMembers(group.id);
if (!members.some((m) => m.userId === ctx.userId)) {
throw new AppError(403, 'Not a group member', 'forbidden');
}
if (msg.payload.senderKeyEpoch !== group.senderKeyEpoch) {
throw new AppError(409, 'Sender key epoch changed', 'epoch_changed');
}
const now = clock(deps);
const retentionMs = deps.retentionDays * 86_400_000;
const effectiveSec = msg.expiresInSeconds ?? (group.disappearingSeconds > 0 ? group.disappearingSeconds : undefined);
const ttlMs = effectiveSec ? Math.min(retentionMs, effectiveSec * 1000) : retentionMs;
const expiresAt = new Date(now.getTime() + ttlMs);
const conversationId = groupConversationId(group.id);
const logicalId = randomUUID();
const senderOtherDevices = (await deps.devices.listActive(ctx.userId)).filter((d) => d.deviceId !== sender.deviceId);
let ownSeq = 0;
let sharedMessageId: string = logicalId;
for (const m of members) {
if (m.userId === ctx.userId) {
if (senderOtherDevices.length === 0) continue;
const mine = await deps.messages.addCopy({
owner: ctx.userId,
messageId: sharedMessageId,
sender: ctx.userId,
senderDevice: sender.deviceId,
conversationId,
kind: 'group',
class: msg.class,
clientId: msg.clientId,
groupPayload: msg.payload,
expiresAt,
});
sharedMessageId = mine.message.messageId;
ownSeq = mine.message.seq;
if (mine.created) {
deps.notifier.newMessage(ctx.userId, mine.message, ctx.deviceDbId);
deps.push?.wake(ctx.userId, ctx.deviceDbId);
}
continue;
}
if (await deps.messages.isBlocked(m.userId, ctx.userId)) continue;
const copy = await deps.messages.addCopy({
owner: m.userId,
messageId: sharedMessageId,
sender: ctx.userId,
senderDevice: sender.deviceId,
conversationId,
kind: 'group',
class: msg.class,
clientId: msg.clientId,
groupPayload: msg.payload,
expiresAt,
});
sharedMessageId = copy.message.messageId;
if (copy.created) {
deps.notifier.newMessage(m.userId, copy.message);
deps.push?.wake(m.userId);
}
}
return { messageId: sharedMessageId, seq: ownSeq };
}

