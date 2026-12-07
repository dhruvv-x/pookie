import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Where ENCRYPTED media blobs live. The server only ever sees ciphertext.
 * Local-disk adapter for dev/single-instance; swap for S3/R2 behind this interface later.
 */
export interface BlobStore {
  /** Stores bytes under a fresh random key and returns the key. */
  put(bytes: Buffer): Promise<string>;
  /** Returns null when the key does not exist. */
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
}

const KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function createDiskBlobStore(dir: string): BlobStore {
  const root = path.resolve(dir);
  const fileFor = (key: string): string | null => (KEY_RE.test(key) ? path.join(root, `${key}.bin`) : null);

  return {
    async put(bytes) {
      await mkdir(root, { recursive: true });
      const key = randomUUID();
      await writeFile(path.join(root, `${key}.bin`), bytes, { flag: 'wx' });
      return key;
    },
    async get(key) {
      const file = fileFor(key);
      if (!file) return null;
      try {
        return await readFile(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },
    async delete(key) {
      const file = fileFor(key);
      if (file) await rm(file, { force: true });
    },
  };
}
