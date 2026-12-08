import { describe, expect, it } from 'vitest';
import {
  isControlPayload,
  payloadSchema,
  summarizeContent,
  truncatePreview,
  wireClassFor,
} from './payload';

const uid = '507f1f77bcf86cd799439011';
const ref = 'client-id-0001';

describe('payload schema', () => {
  it('accepts every Phase 5 payload unchanged (backwards compatible)', () => {
    const ok = [
      { v: 1, type: 'text', text: 'hi' },
      { v: 1, type: 'media', mediaKind: 'image', mediaId: 'm1', fileKey: 'k', nonce: 'n', mime: 'image/jpeg', name: 'a.jpg', size: 10 },
      { v: 1, type: 'contact', name: 'Ann', phone: '1' },
      { v: 1, type: 'location', latitude: 1.5, longitude: -2.5, label: 'x', liveUntil: '2030-01-01T00:00:00Z' },
    ];
    for (const p of ok) expect(payloadSchema.safeParse(p).success).toBe(true);
  });

  it('accepts reply, forwarded and ttl on content', () => {
    const p = {
      v: 1,
      type: 'text',
      text: 'yes',
      replyTo: { ref, senderId: uid, preview: 'are you coming?' },
      forwarded: true,
      ttl: 86_400,
    };
    expect(payloadSchema.safeParse(p).success).toBe(true);
    expect(payloadSchema.safeParse({ ...p, ttl: 5 }).success).toBe(false);
    expect(payloadSchema.safeParse({ ...p, forwarded: false }).success).toBe(false);
  });

  it('validates the four control payloads', () => {
    expect(payloadSchema.safeParse({ v: 1, type: 'edit', target: ref, text: 'new' }).success).toBe(true);
    expect(payloadSchema.safeParse({ v: 1, type: 'edit', target: ref, text: '' }).success).toBe(false);
    expect(payloadSchema.safeParse({ v: 1, type: 'delete', target: ref }).success).toBe(true);
    expect(payloadSchema.safeParse({ v: 1, type: 'reaction', target: ref, emoji: '\u{1F44D}' }).success).toBe(true);
    expect(payloadSchema.safeParse({ v: 1, type: 'reaction', target: ref, emoji: null }).success).toBe(true);
    expect(payloadSchema.safeParse({ v: 1, type: 'reaction', target: ref, emoji: 'x'.repeat(17) }).success).toBe(false);
    expect(payloadSchema.safeParse({ v: 1, type: 'timer', seconds: 604_800 }).success).toBe(true);
    expect(payloadSchema.safeParse({ v: 1, type: 'timer', seconds: 123 }).success).toBe(false);
  });

  it('rejects unknown types, wrong versions and short refs', () => {
    expect(payloadSchema.safeParse({ v: 2, type: 'text', text: 'x' }).success).toBe(false);
    expect(payloadSchema.safeParse({ v: 1, type: 'poll' }).success).toBe(false);
    expect(payloadSchema.safeParse({ v: 1, type: 'delete', target: 'x' }).success).toBe(false);
  });
});

describe('wire class', () => {
  it('maps edits, deletes, reactions and timers to "control" and hides everything else', () => {
    expect(wireClassFor({ v: 1, type: 'edit', target: ref, text: 'a' })).toBe('control');
    expect(wireClassFor({ v: 1, type: 'delete', target: ref })).toBe('control');
    expect(wireClassFor({ v: 1, type: 'reaction', target: ref, emoji: null })).toBe('control');
    expect(wireClassFor({ v: 1, type: 'timer', seconds: 0 })).toBe('control');
    expect(wireClassFor({ v: 1, type: 'text', text: 'a' })).toBe('text');
    expect(wireClassFor({ v: 1, type: 'location', latitude: 0, longitude: 0 })).toBe('text');
    expect(
      wireClassFor({ v: 1, type: 'media', mediaKind: 'file', mediaId: 'm', fileKey: 'k', nonce: 'n', mime: '', name: 'f', size: 1 }),
    ).toBe('media');
  });

  it('isControlPayload matches the class', () => {
    expect(isControlPayload({ v: 1, type: 'timer', seconds: 0 })).toBe(true);
    expect(isControlPayload({ v: 1, type: 'text', text: 'a' })).toBe(false);
  });
});

describe('summaries', () => {
  it('summarises content and truncates previews on one line', () => {
    expect(summarizeContent({ v: 1, type: 'text', text: 'hello' })).toBe('hello');
    expect(summarizeContent({ v: 1, type: 'contact', name: 'Ann' })).toContain('Ann');
    expect(truncatePreview('a\n\n b   c')).toBe('a b c');
    const long = truncatePreview('x'.repeat(500), 20);
    expect(long.length).toBe(20);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('polls (docs/PROTOCOL.md section 23)', () => {
  const poll = { v: 1, type: 'poll', question: 'Lunch?', options: ['Pizza', 'Sushi'], multi: false };

  it('accepts a valid poll with the usual content extras', () => {
    expect(payloadSchema.safeParse(poll).success).toBe(true);
    expect(payloadSchema.safeParse({ ...poll, multi: true, ttl: 86_400, forwarded: true }).success).toBe(true);
  });

  it('trims the question and options and rejects empty ones', () => {
    const parsed = payloadSchema.safeParse({ ...poll, question: '  Lunch?  ', options: [' a ', 'b'] });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === 'poll') {
      expect(parsed.data.question).toBe('Lunch?');
      expect(parsed.data.options).toEqual(['a', 'b']);
    }
    expect(payloadSchema.safeParse({ ...poll, question: '   ' }).success).toBe(false);
    expect(payloadSchema.safeParse({ ...poll, options: ['a', '  '] }).success).toBe(false);
  });

  it('enforces the option count, lengths and the multi flag', () => {
    expect(payloadSchema.safeParse({ ...poll, options: ['only one'] }).success).toBe(false);
    expect(payloadSchema.safeParse({ ...poll, options: Array.from({ length: 12 }, (_, i) => `o${i}`) }).success).toBe(true);
    expect(payloadSchema.safeParse({ ...poll, options: Array.from({ length: 13 }, (_, i) => `o${i}`) }).success).toBe(false);
    expect(payloadSchema.safeParse({ ...poll, question: 'q'.repeat(201) }).success).toBe(false);
    expect(payloadSchema.safeParse({ ...poll, options: ['a', 'x'.repeat(101)] }).success).toBe(false);
    expect(payloadSchema.safeParse({ v: 1, type: 'poll', question: 'Lunch?', options: ['Pizza', 'Sushi'] }).success).toBe(false); // multi is required
  });

  it('validates a vote', () => {
    const vote = { v: 1, type: 'poll_vote', target: ref, choices: [0, 2] };
    expect(payloadSchema.safeParse(vote).success).toBe(true);
    expect(payloadSchema.safeParse({ ...vote, choices: [] }).success).toBe(true); // withdraw
    expect(payloadSchema.safeParse({ ...vote, choices: [12] }).success).toBe(false);
    expect(payloadSchema.safeParse({ ...vote, choices: [-1] }).success).toBe(false);
    expect(payloadSchema.safeParse({ ...vote, choices: [0.5] }).success).toBe(false);
    expect(payloadSchema.safeParse({ ...vote, target: 'x' }).success).toBe(false);
    expect(payloadSchema.safeParse({ ...vote, choices: Array.from({ length: 13 }, () => 0) }).success).toBe(false);
  });

  it('a poll travels as class "text" and a vote as "control", so the server cannot tell them apart from the rest', () => {
    expect(wireClassFor(payloadSchema.parse(poll))).toBe('text');
    const vote = payloadSchema.parse({ v: 1, type: 'poll_vote', target: ref, choices: [1] });
    expect(wireClassFor(vote)).toBe('control');
    expect(isControlPayload(vote)).toBe(true);
    expect(isControlPayload(payloadSchema.parse(poll))).toBe(false);
  });

  it('summarises a poll for the chat list', () => {
    const p = payloadSchema.parse(poll);
    if (p.type !== 'poll') throw new Error('expected poll');
    expect(summarizeContent(p)).toContain('Lunch?');
  });
});
