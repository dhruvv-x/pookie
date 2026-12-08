import type { ControlPayload } from '@pookie/shared';
import { LIMITS } from '@pookie/shared';
import { isValidVote, normalizeChoices, type PollInfo } from './poll';

/**
 * Pure decision logic for incoming `class: "control"` payloads (docs/PROTOCOL.md section 18).
 * No I/O here so the security rules can be unit tested without React Native / SQLite.
 */

/** What the receiver knows about the message a control payload points at. */
export interface ControlTarget {
  conversationId: string;
  senderId: string;
  kind: string;
  deletedAt: string | null;
  editedAt: string | null;
  /** only for `kind === 'poll'`: what the receiver parsed out of the stored poll payload (null = unreadable) */
  poll?: PollInfo | null;
}

export type ControlDecision =
  | { action: 'edit'; target: string; text: string }
  | { action: 'delete'; target: string }
  | { action: 'react'; target: string; emoji: string | null }
  | { action: 'timer'; seconds: number }
  | { action: 'vote'; target: string; choices: number[] }
  | { action: 'wait' } // target not stored yet: keep the control and apply it when the message arrives
  | { action: 'ignore'; reason: string };

export interface ControlContext {
  /** authenticated sender of the control message (set by the server from the JWT, not from the payload) */
  senderId: string;
  conversationId: string;
  /** server time of the control message; used for last-writer-wins */
  createdAt: string;
  /** the target message if it is stored */
  target: ControlTarget | null;
  /** timestamp of the last timer change we applied to this conversation */
  timerUpdatedAt: string | null;
  /** timestamp of the sender's current stored vote on the target poll (last-writer-wins) */
  voteUpdatedAt?: string | null;
}

export function decideControl(control: ControlPayload, ctx: ControlContext): ControlDecision {
  if (control.type === 'timer') {
    if (ctx.timerUpdatedAt && ctx.createdAt <= ctx.timerUpdatedAt) return { action: 'ignore', reason: 'stale_timer' };
    return { action: 'timer', seconds: control.seconds };
  }

  const t = ctx.target;
  if (!t) return { action: 'wait' };
  // A control may only touch messages of ITS OWN conversation.
  if (t.conversationId !== ctx.conversationId) return { action: 'ignore', reason: 'wrong_conversation' };
  if (t.kind === 'system') return { action: 'ignore', reason: 'system_message' };

  switch (control.type) {
    case 'edit':
      // Only the author may edit, and only plain text, and never a deleted message.
      if (t.senderId !== ctx.senderId) return { action: 'ignore', reason: 'not_author' };
      if (t.deletedAt) return { action: 'ignore', reason: 'deleted' };
      if (t.kind !== 'text') return { action: 'ignore', reason: 'not_text' };
      if (t.editedAt && ctx.createdAt <= t.editedAt) return { action: 'ignore', reason: 'stale_edit' };
      return { action: 'edit', target: control.target, text: control.text };
    case 'delete':
      if (t.senderId !== ctx.senderId) return { action: 'ignore', reason: 'not_author' };
      if (t.deletedAt) return { action: 'ignore', reason: 'already_deleted' };
      return { action: 'delete', target: control.target };
    case 'reaction':
      // Either participant may react to any visible message of the chat (including their own).
      if (t.deletedAt) return { action: 'ignore', reason: 'deleted' };
      return { action: 'react', target: control.target, emoji: control.emoji };
    case 'poll_vote':
      // Any participant may vote (group role is checked by decideGroupControl). The vote must fit THIS poll as a whole.
      if (t.deletedAt) return { action: 'ignore', reason: 'deleted' };
      if (t.kind !== 'poll') return { action: 'ignore', reason: 'not_poll' };
      if (!t.poll) return { action: 'ignore', reason: 'bad_poll' };
      if (!isValidVote(control.choices, t.poll)) return { action: 'ignore', reason: 'invalid_vote' };
      if (ctx.voteUpdatedAt && ctx.createdAt <= ctx.voteUpdatedAt) return { action: 'ignore', reason: 'stale_vote' };
      return { action: 'vote', target: control.target, choices: normalizeChoices(control.choices) };
  }
}

/** UI rule (receivers do not enforce it): edits are offered for a limited time after sending. */
export function canEditNow(msg: { isMine: number; kind?: string; status: string; deletedAt?: string | null; createdAt: string }, now = Date.now()): boolean {
  if (msg.isMine !== 1 || msg.kind !== 'text' || msg.deletedAt) return false;
  if (msg.status === 'sending' || msg.status === 'failed') return false;
  return now - Date.parse(msg.createdAt) <= LIMITS.editWindowSeconds * 1000;
}

/** "Delete for everyone" is only possible for my own messages the server already accepted. */
export function canDeleteForEveryone(msg: { isMine: number; status: string; deletedAt?: string | null; kind?: string }): boolean {
  if (msg.isMine !== 1 || msg.deletedAt) return false;
  if (msg.kind === 'system' || msg.kind === 'deleted') return false;
  return msg.status !== 'sending' && msg.status !== 'failed';
}

/** When does a message with this timer vanish? `null` = never. */
export function computeExpiresAt(createdAtIso: string, ttlSeconds: number | undefined): string | null {
  if (!ttlSeconds || ttlSeconds <= 0) return null;
  return new Date(Date.parse(createdAtIso) + ttlSeconds * 1000).toISOString();
}

export function timerLabel(seconds: number): string {
  if (seconds <= 0) return 'Off';
  if (seconds === 86_400) return '24 hours';
  if (seconds === 604_800) return '7 days';
  if (seconds === 7_776_000) return '90 days';
  return `${seconds}s`;
}
