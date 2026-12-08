import { LIMITS, type MediaDisplay } from '@pookie/shared';

/**
 * Pure rules for the local sticker / GIF library (docs/PROTOCOL.md section 25.2). No I/O here, so it is unit tested.
 *
 * A sticker is referred to by a short string `ref`: `b:<id>` is a built-in sticker, `s:<id>` one of "My stickers / Saved GIFs".
 * Recents are a list of refs, newest first.
 */
export const SAVED_LIMIT = LIMITS.maxSavedStickers;
export const RECENTS_LIMIT = LIMITS.maxRecentStickers;

export type ParsedRef = { source: 'builtin' | 'saved'; id: string };

export const builtinRef = (id: string): string => `b:${id}`;
export const savedRef = (id: string): string => `s:${id}`;

export function parseStickerRef(ref: string): ParsedRef | null {
  const m = /^([bs]):([A-Za-z0-9_-]{1,64})$/.exec(ref);
  if (!m) return null;
  return { source: m[1] === 'b' ? 'builtin' : 'saved', id: m[2]! };
}

/** `ref` goes to the front; an older copy of it is removed; the list is cut to `max`. */
export function pushRecent(list: readonly string[], ref: string, max: number = RECENTS_LIMIT): string[] {
  if (!parseStickerRef(ref)) return list.slice(0, max);
  return [ref, ...list.filter((r) => r !== ref)].slice(0, max);
}

/** Reads the stored JSON list; anything that is not a valid ref is dropped (the store is local, but stay defensive). */
export function parseRecents(json: string | null | undefined, max: number = RECENTS_LIMIT): string[] {
  if (!json) return [];
  try {
    const raw: unknown = JSON.parse(json);
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const r of raw) {
      if (typeof r === 'string' && parseStickerRef(r) && !out.includes(r)) out.push(r);
      if (out.length >= max) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** Which library a file belongs to: GIF files are "Saved GIFs", PNG and WebP are "My stickers", anything else is refused. */
export function savedKindFor(mime: string): MediaDisplay | null {
  const m = mime.toLowerCase();
  if (m === 'image/gif') return 'gif';
  if (m === 'image/png' || m === 'image/webp') return 'sticker';
  return null;
}

/** Why a file cannot be added to the library, or `null`. `count` is how many items the library holds now. */
export function savedProblem(mime: string, size: number, count: number): string | null {
  const kind = savedKindFor(mime);
  if (!kind) return 'Only PNG, WebP and GIF files can be saved as stickers.';
  if (kind === 'sticker' && size > LIMITS.maxStickerBytes) return 'A sticker must be 1 MB or smaller.';
  if (kind === 'gif' && size > LIMITS.maxMediaBytes) return 'This GIF is too large.';
  if (size <= 0) return 'This file is empty.';
  if (count >= SAVED_LIMIT) return `My stickers is full (${SAVED_LIMIT}). Delete one first.`;
  return null;
}

export function extensionForMime(mime: string): string {
  switch (mime.toLowerCase()) {
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
    default:
      return 'png';
  }
}

/** Display size: the longer side becomes `max`, the ratio is kept, no side gets thinner than 24. */
export function fitBox(width: number, height: number, max: number): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: max, height: max };
  const scale = max / Math.max(width, height);
  return { width: Math.max(24, Math.round(width * scale)), height: Math.max(24, Math.round(height * scale)) };
}
