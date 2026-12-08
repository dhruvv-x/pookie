import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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

  it('lists stored blobs with their modified time and ignores foreign files', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pookie-blob-'));
    dirs.push(dir);
    const store = createDiskBlobStore(dir);
    expect(await store.list()).toEqual([]);
    const a = await store.put(Buffer.from([1]));
    const b = await store.put(Buffer.from([2]));
    await writeFile(path.join(dir, 'notes.txt'), 'x');
    await writeFile(path.join(dir, 'not-a-uuid.bin'), 'x');
    const listed = await store.list();
    expect(listed.map((e) => e.key).sort()).toEqual([a, b].sort());
    expect(listed.every((e) => e.modifiedAt instanceof Date)).toBe(true);
    await store.delete(a);
    expect((await store.list()).map((e) => e.key)).toEqual([b]);
  });

  it('list() of a directory that does not exist yet is empty', async () => {
    const store = createDiskBlobStore(path.join(tmpdir(), 'pookie-blob-missing-' + Date.now()));
    expect(await store.list()).toEqual([]);
  });

  it('rejects keys that are not generated uuids (no path traversal)', async () => {
    const store = await make();
    expect(await store.get('../../etc/passwd')).toBeNull();
    await expect(store.delete('../x')).resolves.toBeUndefined();
  });
});
