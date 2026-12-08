import { describe, expect, it } from 'vitest';
import type { ControlPayload } from '@pookie/shared';
import { decideGroupControl } from './groupRules';

const ref = 'client-id-0001';
const vote: ControlPayload = { v: 1, type: 'poll_vote', target: ref, choices: [1] };
const base = {
  senderId: '507f1f77bcf86cd799439012',
  conversationId: 'g:abc',
  createdAt: '2026-01-02T00:00:00.000Z',
  timerUpdatedAt: null,
  target: {
    conversationId: 'g:abc',
    senderId: '507f1f77bcf86cd799439011',
    kind: 'poll',
    deletedAt: null,
    editedAt: null,
    poll: { optionCount: 3, multi: false },
  },
};

describe('decideGroupControl: poll votes', () => {
  it('any member, whatever the role, may vote on a poll of the group', () => {
    for (const senderRole of ['member', 'admin', 'owner'] as const) {
      expect(decideGroupControl(vote, { ...base, senderRole })).toEqual({ action: 'vote', target: ref, choices: [1] });
    }
  });

  it('a sender who is not a member (removed, or never joined) cannot vote', () => {
    expect(decideGroupControl(vote, { ...base, senderRole: null })).toEqual({ action: 'ignore', reason: 'not_group_member' });
  });

  it('a vote aimed at a poll of another chat is refused', () => {
    const other = { ...base, senderRole: 'member' as const, target: { ...base.target, conversationId: 'g:other' } };
    expect(decideGroupControl(vote, other)).toEqual({ action: 'ignore', reason: 'wrong_conversation' });
  });
});
