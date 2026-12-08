import { describe, expect, it } from 'vitest';
import type { BlobStore } from './services/blobStore';
import {
  MAX_DELETES_PER_RUN,
  ORPHAN_GRACE_MS,
  computeMediaExpiry,
  parseMediaTtl,
  startMediaCleanup,
  sweepOrphanBlobs,
  type MediaKeyStore,
} from './services/mediaCleanup';
import { AppError } from './utils/errors';

const NOW = new Date('2026-12-08T12:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const key = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function fakeBlobs(initial: Array<{ key: string; modifiedAt: Date }>, failOn: string[] = []) {
  const files = new Map(initial.map((b) => [b.key, b.modifiedAt]));
  const store: Pick<BlobStore, 'list' | 'delete'> = {
    async list() {
      return [...files].map(([k, modifiedAt]) => ({ key: k, modifiedAt }));
    },
    async delete(k) {
      if (failOn.includes(k)) throw new Error('disk error');
      files.delete(k);
    },
  };
  return { store, files };
}

function fakeMedia(known: string[]): MediaKeyStore & { calls: number } {
  const set = new Set(known);
  const m = {
    calls: 0,
    async existingObjectKeys(keys: string[]) {
      m.calls++;
      return new Set(keys.filter((k) => set.has(k)));
    },
  };
  return m;
}

describe('parseMediaTtl', () => {
  it('absent is undefined, a positive integer is accepted', () => {
    expect(parseMediaTtl(undefined)).toBeUndefined();
    expect(parseMediaTtl('86400')).toBe(86400);
  });
  it('rejects anything else with 400', () => {
    for (const bad of ['', '0', '-5', '1.5', 'abc', '1e3', '9999999999', ' 60']) {
      try {
        parseMediaTtl(bad);
        throw new Error('should have thrown for ' + JSON.stringify(bad));
      } catch (e) {
        expect(e).toBeInstanceOf(AppError);
        expect((e as AppError).status).toBe(400);
      }
    }
  });
});

describe('computeMediaExpiry', () => {
  it('uses the retention when the chat has no timer', () => {
    expect(computeMediaExpiry(NOW, 30).getTime()).toBe(NOW.getTime() + 30 * 86_400_000);
  });
  it('uses the timer when it is shorter than the retention', () => {
    expect(computeMediaExpiry(NOW, 30, 86_400).getTime()).toBe(NOW.getTime() + 86_400_000);
  });
  it('never outlives the retention', () => {
    expect(computeMediaExpiry(NOW, 1, 7 * 86_400).getTime()).toBe(NOW.getTime() + 86_400_000);
  });
});

describe('sweepOrphanBlobs', () => {
  it('deletes old blobs that have no Media row and keeps the rest', async () => {
    const blobs = fakeBlobs([
      { key: key(1), modifiedAt: ago(2 * 3_600_000) }, // orphan, old
      { key: key(2), modifiedAt: ago(2 * 3_600_000) }, // still has a row
      { key: key(3), modifiedAt: ago(60_000) }, // orphan-looking but too young
    ]);
    const res = await sweepOrphanBlobs({ blobs: blobs.store, media: fakeMedia([key(2)]), now: NOW });
    expect(res).toEqual({ scanned: 2, deleted: 1, failed: 0 });
    expect([...blobs.files.keys()].sort()).toEqual([key(2), key(3)]);
  });

  it('the grace period is exclusive of younger blobs and inclusive at the boundary', async () => {
    const blobs = fakeBlobs([
      { key: key(1), modifiedAt: ago(ORPHAN_GRACE_MS) },
      { key: key(2), modifiedAt: ago(ORPHAN_GRACE_MS - 1) },
    ]);
    await sweepOrphanBlobs({ blobs: blobs.store, media: fakeMedia([]), now: NOW });
    expect([...blobs.files.keys()]).toEqual([key(2)]);
  });

  it('does not delete anything when the database cannot be read', async () => {
    const blobs = fakeBlobs([{ key: key(1), modifiedAt: ago(3_600_000) }]);
    const broken: MediaKeyStore = {
      async existingObjectKeys() {
        throw new Error('mongo down');
      },
    };
    await expect(sweepOrphanBlobs({ blobs: blobs.store, media: broken, now: NOW })).rejects.toThrow('mongo down');
    expect(blobs.files.size).toBe(1);
  });

  it('counts a failed delete and carries on with the others', async () => {
    const blobs = fakeBlobs(
      [
        { key: key(1), modifiedAt: ago(3_600_000) },
        { key: key(2), modifiedAt: ago(3_600_000) },
      ],
      [key(1)],
    );
    const res = await sweepOrphanBlobs({ blobs: blobs.store, media: fakeMedia([]), now: NOW });
    expect(res).toEqual({ scanned: 2, deleted: 1, failed: 1 });
    expect([...blobs.files.keys()]).toEqual([key(1)]);
  });

  it('stops at the per-run limit, so a wrong database cannot wipe everything at once', async () => {
    const many = Array.from({ length: MAX_DELETES_PER_RUN + 50 }, (_, i) => ({ key: key(i), modifiedAt: ago(3_600_000) }));
    const blobs = fakeBlobs(many);
    const res = await sweepOrphanBlobs({ blobs: blobs.store, media: fakeMedia([]), now: NOW });
    expect(res.deleted).toBe(MAX_DELETES_PER_RUN);
    expect(blobs.files.size).toBe(50);
  });

  it('looks up keys in chunks', async () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ key: key(i), modifiedAt: ago(3_600_000) }));
    const media = fakeMedia(many.map((b) => b.key));
    const res = await sweepOrphanBlobs({ blobs: fakeBlobs(many).store, media, now: NOW });
    expect(res.deleted).toBe(0);
    expect(media.calls).toBe(3);
  });

  it('a second run right after finds nothing (idempotent)', async () => {
    const blobs = fakeBlobs([{ key: key(1), modifiedAt: ago(3_600_000) }]);
    const media = fakeMedia([]);
    expect((await sweepOrphanBlobs({ blobs: blobs.store, media, now: NOW })).deleted).toBe(1);
    expect((await sweepOrphanBlobs({ blobs: blobs.store, media, now: NOW })).deleted).toBe(0);
  });
});

describe('startMediaCleanup', () => {
  it('runs at start, never overlaps itself and recovers after a failing run', async () => {
    let failing = true;
    let active = 0;
    let maxActive = 0;
    const blobs = {
      async list() {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        return [{ key: key(1), modifiedAt: new Date(0) }];
      },
      async delete() {},
    };
    const media: MediaKeyStore = {
      async existingObjectKeys() {
        if (failing) throw new Error('boom');
        return new Set();
      },
    };
    const job = startMediaCleanup({ blobs, media }, 1_000_000);
    const overlapped = await job.tick(); // the start-up run is still going
    expect(overlapped).toBeNull();
    await new Promise((r) => setTimeout(r, 60));
    failing = false;
    expect(await job.tick()).toEqual({ scanned: 1, deleted: 1, failed: 0 });
    expect(maxActive).toBe(1);
    job.stop();
  });
});
