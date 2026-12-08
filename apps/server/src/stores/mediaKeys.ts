import { Media } from '../models/Media';
import type { MediaKeyStore } from '../services/mediaCleanup';

/** Which of these blob keys still have a Media row. Throws when MongoDB cannot be read, so the sweep deletes nothing. */
export function createMongoMediaKeyStore(): MediaKeyStore {
  return {
    async existingObjectKeys(keys) {
      if (keys.length === 0) return new Set<string>();
      const docs = await Media.find({ objectKey: { $in: keys } }).select('objectKey').lean();
      return new Set(docs.map((d) => String(d.objectKey)));
    },
  };
}
