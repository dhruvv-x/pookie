import { describe, expect, it } from 'vitest';
import { LIMITS } from '@pookie/shared';
import {
  builtinRef,
  extensionForMime,
  fitBox,
  parseRecents,
  parseStickerRef,
  pushRecent,
  savedKindFor,
  savedProblem,
  savedRef,
} from './stickerRules';

describe('sticker refs and recents', () => {
  it('parses built-in and saved refs and nothing else', () => {
    expect(parseStickerRef(builtinRef('smile'))).toEqual({ source: 'builtin', id: 'smile' });
    expect(parseStickerRef(savedRef('abc_123-x'))).toEqual({ source: 'saved', id: 'abc_123-x' });
    for (const bad of ['', 'x:smile', 'b:', 'b:a b', 'b:../x', 's:' + 'a'.repeat(65)]) expect(parseStickerRef(bad)).toBeNull();
  });

  it('puts the newest first, removes the older copy, and keeps at most 30', () => {
    expect(pushRecent(['b:a', 'b:b'], 'b:b')).toEqual(['b:b', 'b:a']);
    expect(pushRecent(['b:a'], 's:z')).toEqual(['s:z', 'b:a']);
    let list: string[] = [];
    for (let i = 0; i < 40; i++) list = pushRecent(list, `s:id${i}`);
    expect(list).toHaveLength(LIMITS.maxRecentStickers);
    expect(list[0]).toBe('s:id39');
    expect(list[29]).toBe('s:id10');
  });

  it('ignores an invalid ref', () => {
    expect(pushRecent(['b:a'], 'nonsense')).toEqual(['b:a']);
  });

  it('reads stored recents defensively', () => {
    expect(parseRecents(null)).toEqual([]);
    expect(parseRecents('not json')).toEqual([]);
    expect(parseRecents('{"a":1}')).toEqual([]);
    expect(parseRecents(JSON.stringify(['b:a', 5, 'bad', 'b:a', 's:z']))).toEqual(['b:a', 's:z']);
    expect(parseRecents(JSON.stringify(Array.from({ length: 50 }, (_, i) => `b:x${i}`)))).toHaveLength(30);
  });
});

describe('what can be saved', () => {
  it('sorts files into stickers and GIFs', () => {
    expect(savedKindFor('image/gif')).toBe('gif');
    expect(savedKindFor('IMAGE/PNG')).toBe('sticker');
    expect(savedKindFor('image/webp')).toBe('sticker');
    expect(savedKindFor('image/jpeg')).toBeNull();
    expect(savedKindFor('video/mp4')).toBeNull();
  });

  it('applies the size and library limits', () => {
    expect(savedProblem('image/png', 1000, 0)).toBeNull();
    expect(savedProblem('image/png', LIMITS.maxStickerBytes, 0)).toBeNull();
    expect(savedProblem('image/png', LIMITS.maxStickerBytes + 1, 0)).toMatch(/1 MB/);
    expect(savedProblem('image/gif', LIMITS.maxStickerBytes + 1, 0)).toBeNull();
    expect(savedProblem('image/gif', LIMITS.maxMediaBytes + 1, 0)).toMatch(/too large/);
    expect(savedProblem('image/jpeg', 10, 0)).toMatch(/PNG, WebP and GIF/);
    expect(savedProblem('image/png', 0, 0)).toMatch(/empty/);
    expect(savedProblem('image/png', 10, LIMITS.maxSavedStickers - 1)).toBeNull();
    expect(savedProblem('image/png', 10, LIMITS.maxSavedStickers)).toMatch(/full/);
  });

  it('picks a file extension from the mime type', () => {
    expect(extensionForMime('image/gif')).toBe('gif');
    expect(extensionForMime('image/webp')).toBe('webp');
    expect(extensionForMime('image/png')).toBe('png');
  });
});

describe('fitBox', () => {
  it('keeps the ratio and makes the longer side the maximum', () => {
    expect(fitBox(256, 256, 150)).toEqual({ width: 150, height: 150 });
    expect(fitBox(400, 200, 200)).toEqual({ width: 200, height: 100 });
    expect(fitBox(100, 400, 200)).toEqual({ width: 50, height: 200 });
  });
  it('never makes a side thinner than 24 and survives bad input', () => {
    expect(fitBox(4096, 10, 150).height).toBe(24);
    expect(fitBox(0, 0, 150)).toEqual({ width: 150, height: 150 });
  });
});
