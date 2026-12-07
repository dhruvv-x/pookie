import * as SecureStore from 'expo-secure-store';
import type { KeyValueStore } from './kvStore';

/**
 * Keychain (iOS) / Keystore (Android) backed store.
 * AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: not copied to other devices through backups.
 */
export function createSecureKeyValueStore(): KeyValueStore {
  const options = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
  return {
    get: (key) => SecureStore.getItemAsync(key, options),
    set: (key, value) => SecureStore.setItemAsync(key, value, options),
    delete: (key) => SecureStore.deleteItemAsync(key, options),
  };
}
