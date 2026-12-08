import { logger } from '../config/logger';
import { badRequest } from '../utils/errors';
import type { BlobStore } from './blobStore';

/** What the sweep needs to know about the database: which blob keys still have a `Media` row. */
export interface MediaKeyStore {
  /** Returns the subset of `keys` that belong to an existing Media row. Must throw when the database cannot be read. */
  existingObjectKeys(keys: string[]): Promise<Set<string>>;
}

/** A blob younger than this is never touched (an upload may still be registering). PROTOCOL.md section 8. */
export const ORPHAN_GRACE_MS = 30 * 60_000;
/** Upper bound per run, so a misconfiguration cannot wipe the whole store in one go. */
export const MAX_DELETES_PER_RUN = 500;
export const SWEEP_EVERY_MS = 5 * 60_000;
const KEY_CHUNK = 200;

/** Optional `expiresInSeconds` query value of an upload. Undefined when absent; 400 when present and not a positive integer. */
export function parseMediaTtl(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d{1,9}$/.test(raw)) throw badRequest('expiresInSeconds is invalid');
  const n = Number(raw);
  if (n < 1) throw badRequest('expiresInSeconds is invalid');
  return n;
}

/** `upload time + min(retention, ttl)`; just the retention when the chat has no disappearing timer. */
export function computeMediaExpiry(now: Date, retentionDays: number, ttlSeconds?: number): Date {
  const retentionMs = retentionDays * 86_400_000;
  const ttlMs = ttlSeconds === undefined ? retentionMs : Math.min(retentionMs, ttlSeconds * 1000);
  return new Date(now.getTime() + ttlMs);
}

export interface SweepResult {
  scanned: number;
  deleted: number;
  failed: number;
}

/**
 * Deletes blobs that have no `Media` row any more (the TTL index removed the row at `expiresAt`, or an upload
 * crashed half way). Idempotent and safe to run on several instances at once.
 */
export async function sweepOrphanBlobs(params: {
  blobs: Pick<BlobStore, 'list' | 'delete'>;
  media: MediaKeyStore;
  now: Date;
  graceMs?: number;
  maxDeletes?: number;
}): Promise<SweepResult> {
  const cutoff = params.now.getTime() - (params.graceMs ?? ORPHAN_GRACE_MS);
  const maxDeletes = params.maxDeletes ?? MAX_DELETES_PER_RUN;
  const old = (await params.blobs.list()).filter((b) => b.modifiedAt.getTime() <= cutoff);
  let deleted = 0;
  let failed = 0;
  for (let i = 0; i < old.length && deleted < maxDeletes; i += KEY_CHUNK) {
    const chunk = old.slice(i, i + KEY_CHUNK);
    const known = await params.media.existingObjectKeys(chunk.map((b) => b.key));
    for (const blob of chunk) {
      if (known.has(blob.key)) continue;
      if (deleted >= maxDeletes) break;
      try {
        await params.blobs.delete(blob.key);
        deleted++;
      } catch {
        failed++;
      }
    }
  }
  return { scanned: old.length, deleted, failed };
}

/** Runs the orphan sweep in the background. One run at a time per instance; a failed run is logged and retried later. */
export function startMediaCleanup(
  deps: { blobs: Pick<BlobStore, 'list' | 'delete'>; media: MediaKeyStore },
  intervalMs = SWEEP_EVERY_MS,
): { stop(): void; tick(): Promise<SweepResult | null> } {
  let running = false;
  const tick = async (): Promise<SweepResult | null> => {
    if (running) return null;
    running = true;
    try {
      const result = await sweepOrphanBlobs({ ...deps, now: new Date() });
      if (result.deleted > 0 || result.failed > 0) logger.info(result, 'media cleanup');
      return result;
    } catch (err) {
      logger.error({ err: (err as Error).message }, 'media cleanup failed');
      return null;
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  void tick();
  return { stop: () => clearInterval(timer), tick };
}
