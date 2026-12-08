import { Directory, File, Paths } from 'expo-file-system';
import { Image } from 'react-native';
import { LIMITS, type MediaDisplay } from '@pookie/shared';
import { getSodium } from '../auth/sodium';
import { builtinRef, extensionForMime, savedKindFor, savedProblem, savedRef } from '../chat/stickerRules';
import type { LocalDatabase, SavedStickerRow } from '../db/database';
import { describeError } from '../lib/errorMessages';
import { base64ToBytes } from '../lib/base64';
import type { BuiltinSticker } from './builtin';

/**
 * Device side of the sticker library (docs/PROTOCOL.md section 25.2): the image files of "My stickers / Saved GIFs".
 * The rows live in SQLCipher (`saved_stickers`); the files live in the app's own `stickers` folder.
 */

/** An error whose text is already written for the user. */
export class StickerError extends Error {}

export function stickerErrorText(err: unknown): string {
  return err instanceof StickerError ? err.message : describeError(err);
}

/** Everything `ChatService.sendMediaFile` needs to send one sticker or GIF. */
export interface SendableSticker {
  ref: string;
  uri: string;
  mime: string;
  name: string;
  size: number;
  width: number;
  height: number;
  display: MediaDisplay;
}

function stickerDir(): Directory {
  const dir = new Directory(Paths.document, 'stickers');
  if (!dir.exists) dir.create();
  return dir;
}

export function savedFileUri(row: SavedStickerRow): string {
  return new File(stickerDir(), row.fileName).uri;
}

export function builtinDataUri(s: BuiltinSticker): string {
  return `data:${s.mime};base64,${s.pngBase64}`;
}

/** A built-in sticker is written to the cache folder the first time it is sent (the encrypt step reads a file). */
export function builtinToSendable(s: BuiltinSticker): SendableSticker {
  const file = new File(Paths.cache, `pookie_builtin_${s.id}.png`);
  const bytes = base64ToBytes(s.pngBase64);
  if (!file.exists) {
    file.create();
    file.write(bytes);
  }
  return {
    ref: builtinRef(s.id),
    uri: file.uri,
    mime: s.mime,
    name: `${s.id}.png`,
    size: bytes.length,
    width: s.width,
    height: s.height,
    display: 'sticker',
  };
}

export function savedToSendable(row: SavedStickerRow): SendableSticker {
  return {
    ref: savedRef(row.id),
    uri: savedFileUri(row),
    mime: row.mime,
    name: row.kind === 'gif' ? `${row.id}.gif` : `${row.id}.${extensionForMime(row.mime)}`,
    size: row.size,
    width: row.width,
    height: row.height,
    display: row.kind,
  };
}

function imageSize(uri: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    Image.getSize(uri, (width, height) => resolve({ width, height }), reject);
  });
}

async function newId(): Promise<string> {
  const sodium = await getSodium();
  return Array.from(sodium.randombytes_buf(12), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Copies an image file into "My stickers" (PNG / WebP) or "Saved GIFs" (GIF). `width` / `height` are used when the
 * caller knows them (a received sticker), otherwise they are read from the image. Throws `StickerError` with a user text.
 */
export async function addSavedFromFile(
  db: LocalDatabase,
  src: { uri: string; mime: string; width?: number | undefined; height?: number | undefined },
): Promise<SavedStickerRow> {
  const kind = savedKindFor(src.mime);
  const file = new File(src.uri);
  const size = file.size ?? 0;
  const problem = savedProblem(src.mime, size, await db.countSavedStickers());
  if (problem || !kind) throw new StickerError(problem ?? 'This file cannot be saved as a sticker.');

  let { width, height } = src;
  if (width === undefined || height === undefined) {
    try {
      ({ width, height } = await imageSize(src.uri));
    } catch {
      throw new StickerError('This image could not be read.');
    }
  }
  if (!(width >= 1) || !(height >= 1) || width > LIMITS.maxDisplayDimension || height > LIMITS.maxDisplayDimension) {
    throw new StickerError(`The image must be between 1 and ${LIMITS.maxDisplayDimension} pixels on each side.`);
  }

  const id = await newId();
  const fileName = `${id}.${extensionForMime(src.mime)}`;
  const dest = new File(stickerDir(), fileName);
  file.copy(dest);
  const row: SavedStickerRow = {
    id,
    kind,
    fileName,
    mime: src.mime.toLowerCase(),
    width: Math.round(width),
    height: Math.round(height),
    size,
    createdAt: new Date().toISOString(),
  };
  try {
    await db.insertSavedSticker(row);
  } catch (err) {
    if (dest.exists) dest.delete();
    if (err instanceof Error && err.message === 'sticker_limit') throw new StickerError(`My stickers is full (${LIMITS.maxSavedStickers}). Delete one first.`);
    throw err;
  }
  return row;
}

/** Removes the row and its file. */
export async function deleteSaved(db: LocalDatabase, id: string): Promise<void> {
  const row = await db.deleteSavedSticker(id);
  if (!row) return;
  const file = new File(stickerDir(), row.fileName);
  if (file.exists) file.delete();
}

/** Sign-out: the library is private to this account, so its files go together with the database. */
export function wipeStickerFiles(): void {
  try {
    const dir = new Directory(Paths.document, 'stickers');
    if (dir.exists) dir.delete();
  } catch {
    // best effort: the database (and with it every reference to these files) is wiped anyway
  }
}
