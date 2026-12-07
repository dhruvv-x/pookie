import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDiskBlobStore } from './blobStore';

describe('disk blob store', () => {
  const dirs: string[] = [];
  const make = async () => {
    const d = await mkdtemp(path.join(tmpdir(), 'pookie-blob-'));
    dirs.push(d);
    return createDiskBlobStore(d);
  };
  afterAll(async () => {
    await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  });

  it('round-trips bytes and deletes', async () => {
    const store = await make();
    const key = await store.put(Buffer.from([1, 2, 3]));
    expect([...(await store.get(key))!]).toEqual([1, 2, 3]);
    await store.delete(key);
    expect(await store.get(key)).toBeNull();
  });

  it('rejects keys that are not generated uuids (no path traversal)', async () => {
    const store = await make();
    expect(await store.get('../../etc/passwd')).toBeNull();
    await expect(store.delete('../x')).resolves.toBeUndefined();
  });
});
