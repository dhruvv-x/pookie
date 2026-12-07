import { describe, expect, it } from 'vitest';
import { reportUserSchema, userIdParamSchema } from './moderation';

describe('reportUserSchema', () => {
  it('accepts a reason only, trims the note and accepts evidence', () => {
    expect(reportUserSchema.parse({ reason: 'spam' })).toEqual({ reason: 'spam' });
    expect(reportUserSchema.parse({ reason: 'abuse', note: '  hi  ' }).note).toBe('hi');
    const ok = reportUserSchema.safeParse({
      reason: 'illegal',
      evidence: [{ messageId: 'm1', sentAt: '2026-01-01T10:00:00.000Z', plaintext: 'x' }],
    });
    expect(ok.success).toBe(true);
  });

  it('rejects unknown reasons, long notes, too much or malformed evidence', () => {
    expect(reportUserSchema.safeParse({ reason: 'rude' }).success).toBe(false);
    expect(reportUserSchema.safeParse({ reason: 'spam', note: 'x'.repeat(1001) }).success).toBe(false);
    const item = { messageId: 'm', sentAt: '2026-01-01T10:00:00.000Z', plaintext: 'x' };
    expect(reportUserSchema.safeParse({ reason: 'spam', evidence: Array(11).fill(item) }).success).toBe(false);
    expect(reportUserSchema.safeParse({ reason: 'spam', evidence: [{ ...item, sentAt: 'yesterday' }] }).success).toBe(false);
    expect(reportUserSchema.safeParse({ reason: 'spam', evidence: [{ ...item, plaintext: 'x'.repeat(4001) }] }).success).toBe(false);
  });

  it('user id param must be an object id', () => {
    expect(userIdParamSchema.safeParse({ id: 'a'.repeat(24) }).success).toBe(true);
    expect(userIdParamSchema.safeParse({ id: 'nope' }).success).toBe(false);
  });
});
