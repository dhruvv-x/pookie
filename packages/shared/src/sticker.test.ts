import { describe, expect, it } from 'vitest';
import { LIMITS } from './constants';
import { displayProblem, effectiveDisplay, payloadSchema, summarizeContent, wireClassFor } from './payload';

const media = (over: Record<string, unknown> = {}) => ({
  v: 1 as const,
  type: 'media' as const,
  mediaKind: 'image' as const,
  mediaId: 'm1',
  fileKey: 'k',
  nonce: 'n',
  mime: 'image/png',
  name: 'sticker.png',
  size: 2000,
  ...over,
});

function parse(over: Record<string, unknown>) {
  const r = payloadSchema.safeParse(media(over));
  if (!r.success || r.data.type !== 'media') throw new Error('not a media payload');
  return r.data;
}

describe('sticker / GIF payload (PROTOCOL section 25)', () => {
  it('a plain media message is unchanged and has no display', () => {
    const p = parse({ mime: 'image/jpeg', name: 'a.jpg' });
    expect(effectiveDisplay(p)).toBeUndefined();
    expect(displayProblem(p)).toBeNull();
    expect(summarizeContent(p)).toBe('\u{1F4F7} Photo');
  });

  it('accepts a PNG / WebP sticker up to 1 MiB with width and height', () => {
    expect(effectiveDisplay(parse({ display: 'sticker', width: 256, height: 256 }))).toBe('sticker');
    expect(effectiveDisplay(parse({ display: 'sticker', mime: 'image/webp', width: 512, height: 300, size: LIMITS.maxStickerBytes }))).toBe('sticker');
    expect(wireClassFor(parse({ display: 'sticker', width: 1, height: 1 }))).toBe('media');
  });

  it('rejects a sticker that is too big, the wrong type or has no size', () => {
    expect(displayProblem(parse({ display: 'sticker', width: 8, height: 8, size: LIMITS.maxStickerBytes + 1 }))).toMatch(/1 MB/);
    expect(displayProblem(parse({ display: 'sticker', width: 8, height: 8, mime: 'image/jpeg' }))).toMatch(/WebP or PNG/);
    expect(displayProblem(parse({ display: 'sticker', width: 8, height: 8, mime: 'image/gif' }))).toMatch(/WebP or PNG/);
    expect(displayProblem(parse({ display: 'sticker', width: 8 }))).toMatch(/width and height/);
    expect(displayProblem(parse({ display: 'sticker', height: 8 }))).toMatch(/width and height/);
  });

  it('accepts a GIF up to maxMediaBytes, not a PNG shown as GIF', () => {
    expect(effectiveDisplay(parse({ display: 'gif', mime: 'image/gif', name: 'a.gif', width: 320, height: 200, size: 5_000_000 }))).toBe('gif');
    expect(effectiveDisplay(parse({ display: 'gif', mime: 'image/gif', width: 1, height: 1, size: LIMITS.maxMediaBytes }))).toBe('gif');
    expect(displayProblem(parse({ display: 'gif', mime: 'image/gif', width: 1, height: 1, size: LIMITS.maxMediaBytes + 1 }))).toMatch(/too large/);
    expect(displayProblem(parse({ display: 'gif', mime: 'image/png', width: 1, height: 1 }))).toMatch(/GIF image/);
  });

  it('display only applies to images', () => {
    for (const mediaKind of ['video', 'audio', 'file'] as const) {
      const p = parse({ display: 'sticker', mediaKind, width: 8, height: 8 });
      expect(displayProblem(p)).toMatch(/only an image/);
      expect(effectiveDisplay(p)).toBeUndefined();
    }
  });

  it('a receiver that finds a violation shows plain media (the payload itself still parses)', () => {
    const p = parse({ display: 'sticker', mime: 'image/jpeg', width: 8, height: 8 });
    expect(effectiveDisplay(p)).toBeUndefined();
    expect(summarizeContent(p)).toBe('\u{1F4F7} Photo');
  });

  it('width and height must be 1..4096 integers', () => {
    for (const bad of [0, -1, 4097, 1.5]) {
      expect(payloadSchema.safeParse(media({ display: 'sticker', width: bad, height: 8 })).success).toBe(false);
      expect(payloadSchema.safeParse(media({ display: 'sticker', width: 8, height: bad })).success).toBe(false);
    }
    expect(payloadSchema.safeParse(media({ display: 'sticker', width: 4096, height: 1 })).success).toBe(true);
    expect(payloadSchema.safeParse(media({ display: 'banner' })).success).toBe(false);
  });

  it('summaries say Sticker and GIF (chat list and local search use them)', () => {
    expect(summarizeContent(parse({ display: 'sticker', width: 8, height: 8, caption: 'ignored' }))).toBe('Sticker');
    expect(summarizeContent(parse({ display: 'gif', mime: 'image/gif', width: 8, height: 8 }))).toBe('GIF');
  });
});
