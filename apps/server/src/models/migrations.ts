import { logger } from '../config/logger';
import { User } from './User';

/**
 * Phase 1 created unique indexes on phoneHash and firebaseUid. New users have neither field, so the
 * second signup would fail with a duplicate-null error. Drop them once; ignore "not found".
 */
export async function dropLegacyUserIndexes(): Promise<void> {
  for (const name of ['phoneHash_1', 'firebaseUid_1']) {
    try {
      await User.collection.dropIndex(name);
      logger.info({ index: name }, 'dropped legacy user index');
    } catch (err) {
      const e = err as { code?: number; codeName?: string };
      const missing = e.code === 27 || e.code === 26 || e.codeName === 'IndexNotFound' || e.codeName === 'NamespaceNotFound';
      if (!missing) throw err;
    }
  }
}
