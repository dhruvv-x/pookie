import { describe, expect, it } from 'vitest';
import type { ControlPayload } from '@pookie/shared';
import { canDeleteForEveryone, canEditNow, computeExpiresAt, decideControl, timerLabel, type ControlContext } from './controlRules';

const alice = '507f1f77bcf86cd799439011';
const bob = '507f1f77bcf86cd799439012';
const ref = 'client-id-0001';
const edit: ControlPayload = { v: 1, type: 'edit', target: ref, text: 'fixed' };
const del: ControlPayload = { v: 1, type: 'delete', target: ref };
const react: ControlPayload = { v: 1, type: 'reaction', target: ref, emoji: '\u{1F44D}' };

function ctx(over: Partial<Omit<ControlContext, 'target'>> & { target?: Partial<NonNullable<ControlContext['target']>> | null } = {}): ControlContext {
  const { target, ...rest } = over;
  return {
    senderId: alice,
    conversationId: 'c1',
    createdAt: '2026-01-02T00:00:00.000Z',
    timerUpdatedAt: null,
    target:
      target === null
        ? null
        : { conversationId: 'c1', senderId: alice, kind: 'text', deletedAt: null, editedAt: null, ...target },
    ...rest,
  };
}

describe('decideControl', () => {
  it('lets the author edit and delete', () => {
    expect(decideControl(edit, ctx())).toEqual({ action: 'edit', target: ref, text: 'fixed' });
    expect(decideControl(del, ctx())).toEqual({ action: 'delete', target: ref });
  });

  it('refuses edits and deletes by someone who is not the author', () => {
    const c = ctx({ senderId: bob });
    expect(decideControl(edit, c)).toEqual({ action: 'ignore', reason: 'not_author' });
    expect(decideControl(del, c)).toEqual({ action: 'ignore', reason: 'not_author' });
  });

  it('lets either participant react', () => {
    expect(decideControl(react, ctx({ senderId: bob }))).toEqual({ action: 'react', target: ref, emoji: '\u{1F44D}' });
  });

  it('never crosses conversations', () => {
    const c = ctx({ target: { conversationId: 'other' } });
    for (const p of [edit, del, react]) expect(decideControl(p, c)).toEqual({ action: 'ignore', reason: 'wrong_conversation' });
  });

  it('waits when the target has not arrived yet', () => {
    for (const p of [edit, del, react]) expect(decideControl(p, ctx({ target: null }))).toEqual({ action: 'wait' });
  });

  it('only edits text, never deleted messages, and ignores stale edits', () => {
    expect(decideControl(edit, ctx({ target: { kind: 'media' } }))).toEqual({ action: 'ignore', reason: 'not_text' });
    expect(decideControl(edit, ctx({ target: { deletedAt: 'x' } }))).toEqual({ action: 'ignore', reason: 'deleted' });
    expect(decideControl(edit, ctx({ target: { editedAt: '2026-01-03T00:00:00.000Z' } }))).toEqual({ action: 'ignore', reason: 'stale_edit' });
  });

  it('is idempotent for deletes and refuses reactions on deleted messages', () => {
    expect(decideControl(del, ctx({ target: { deletedAt: 'x' } }))).toEqual({ action: 'ignore', reason: 'already_deleted' });
    expect(decideControl(react, ctx({ target: { deletedAt: 'x' } }))).toEqual({ action: 'ignore', reason: 'deleted' });
  });

  it('does not let a control touch local system notices', () => {
    expect(decideControl(del, ctx({ target: { kind: 'system' } }))).toEqual({ action: 'ignore', reason: 'system_message' });
  });

  it('applies timer changes last-writer-wins', () => {
    const t: ControlPayload = { v: 1, type: 'timer', seconds: 86_400 };
    expect(decideControl(t, ctx({ target: null }))).toEqual({ action: 'timer', seconds: 86_400 });
    expect(decideControl(t, ctx({ target: null, timerUpdatedAt: '2026-01-03T00:00:00.000Z' }))).toEqual({ action: 'ignore', reason: 'stale_timer' });
  });
});

describe('UI rules', () => {
  const now = Date.parse('2026-01-01T00:10:00.000Z');
  const base = { isMine: 1, kind: 'text', status: 'sent', createdAt: '2026-01-01T00:00:00.000Z' };

  it('allows edit only for own, sent, text, recent messages', () => {
    expect(canEditNow(base, now)).toBe(true);
    expect(canEditNow({ ...base, createdAt: '2025-12-31T00:00:00.000Z' }, now)).toBe(false);
    expect(canEditNow({ ...base, isMine: 0 }, now)).toBe(false);
    expect(canEditNow({ ...base, kind: 'media' }, now)).toBe(false);
    expect(canEditNow({ ...base, status: 'failed' }, now)).toBe(false);
    expect(canEditNow({ ...base, deletedAt: 'x' }, now)).toBe(false);
  });

  it('allows delete-for-everyone only for own messages the server accepted', () => {
    expect(canDeleteForEveryone(base)).toBe(true);
    expect(canDeleteForEveryone({ ...base, status: 'sending' })).toBe(false);
    expect(canDeleteForEveryone({ ...base, isMine: 0 })).toBe(false);
    expect(canDeleteForEveryone({ ...base, deletedAt: 'x' })).toBe(false);
  });

  it('computes expiry and labels timers', () => {
    expect(computeExpiresAt('2026-01-01T00:00:00.000Z', 86_400)).toBe('2026-01-02T00:00:00.000Z');
    expect(computeExpiresAt('2026-01-01T00:00:00.000Z', 0)).toBeNull();
    expect(computeExpiresAt('2026-01-01T00:00:00.000Z', undefined)).toBeNull();
    expect([0, 86_400, 604_800].map(timerLabel)).toEqual(['Off', '24 hours', '7 days']);
  });
});

describe('decideControl: poll votes (docs/PROTOCOL.md section 23)', () => {
  const vote = (choices: number[]): ControlPayload => ({ v: 1, type: 'poll_vote', target: ref, choices });
  const pollTarget = { kind: 'poll', poll: { optionCount: 3, multi: false } };

  it('lets any participant vote, the creator included, and normalizes the choices', () => {
    expect(decideControl(vote([1]), ctx({ senderId: bob, target: pollTarget }))).toEqual({ action: 'vote', target: ref, choices: [1] });
    expect(decideControl(vote([2]), ctx({ senderId: alice, target: pollTarget }))).toEqual({ action: 'vote', target: ref, choices: [2] });
    const multiTarget = { kind: 'poll', poll: { optionCount: 4, multi: true } };
    expect(decideControl(vote([3, 0]), ctx({ senderId: bob, target: multiTarget }))).toEqual({ action: 'vote', target: ref, choices: [0, 3] });
  });

  it('a withdrawal ([]) is a valid vote', () => {
    expect(decideControl(vote([]), ctx({ senderId: bob, target: pollTarget }))).toEqual({ action: 'vote', target: ref, choices: [] });
  });

  it('refuses a vote that does not fit the poll, as a whole', () => {
    const c = ctx({ senderId: bob, target: pollTarget });
    expect(decideControl(vote([3]), c)).toEqual({ action: 'ignore', reason: 'invalid_vote' });
    expect(decideControl(vote([0, 1]), c)).toEqual({ action: 'ignore', reason: 'invalid_vote' }); // single choice
    expect(decideControl(vote([1, 1]), ctx({ senderId: bob, target: { kind: 'poll', poll: { optionCount: 3, multi: true } } }))).toEqual({
      action: 'ignore',
      reason: 'invalid_vote',
    });
  });

  it('only votes on polls: other kinds, deleted polls, unreadable polls and other chats are refused', () => {
    expect(decideControl(vote([0]), ctx({ target: { kind: 'text' } }))).toEqual({ action: 'ignore', reason: 'not_poll' });
    expect(decideControl(vote([0]), ctx({ target: { ...pollTarget, deletedAt: '2026-01-01T00:00:00.000Z' } }))).toEqual({
      action: 'ignore',
      reason: 'deleted',
    });
    expect(decideControl(vote([0]), ctx({ target: { kind: 'poll', poll: null } }))).toEqual({ action: 'ignore', reason: 'bad_poll' });
    expect(decideControl(vote([0]), ctx({ target: { ...pollTarget, conversationId: 'other' } }))).toEqual({
      action: 'ignore',
      reason: 'wrong_conversation',
    });
  });

  it('waits when the poll is not stored yet, and ignores a stale vote', () => {
    expect(decideControl(vote([0]), ctx({ target: null }))).toEqual({ action: 'wait' });
    const stale = ctx({ target: pollTarget, voteUpdatedAt: '2026-01-02T00:00:00.000Z' }); // same time as createdAt
    expect(decideControl(vote([0]), stale)).toEqual({ action: 'ignore', reason: 'stale_vote' });
    const newer = ctx({ target: pollTarget, voteUpdatedAt: '2026-01-01T00:00:00.000Z' });
    expect(decideControl(vote([0]), newer)).toEqual({ action: 'vote', target: ref, choices: [0] });
  });
});
