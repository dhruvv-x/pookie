import type { KeyValueStore } from '../lib/kvStore';
import type { DeviceIdentity, SodiumApi } from './deviceCrypto';
import { generateDeviceIdentity, parseDeviceIdentity } from './deviceCrypto';
import { PrekeyStore } from './prekeys';

export const DEVICE_KEY = 'pookie.device';

/**
 * The device uuid + private keys live ONLY in SecureStore. On logout / session end we delete them all:
 * the next login (maybe another user on this phone) starts with a fresh uuid and fresh keys.
 */
export class DeviceIdentityStore {
  private readonly store: KeyValueStore;
  private readonly getSodium: () => Promise<SodiumApi>;
  private pending: Promise<DeviceIdentity> | null = null;
  /** Rotating signed prekeys of this device (docs/PROTOCOL.md section 26). Wiped together with the identity. */
  readonly prekeys: PrekeyStore;

  constructor(store: KeyValueStore, getSodium: () => Promise<SodiumApi>) {
    this.store = store;
    this.getSodium = getSodium;
    this.prekeys = new PrekeyStore(store, getSodium);
  }

  /** Existing identity, or a new one that is saved before it is returned. Concurrent calls share one result. */
  getOrCreate(): Promise<DeviceIdentity> {
    if (!this.pending) {
      this.pending = this.load().finally(() => {
        this.pending = null;
      });
    }
    return this.pending;
  }

  private async load(): Promise<DeviceIdentity> {
    const existing = parseDeviceIdentity(await this.store.get(DEVICE_KEY));
    if (existing) return existing;
    const created = await generateDeviceIdentity(await this.getSodium());
    await this.store.set(DEVICE_KEY, JSON.stringify(created));
    return created;
  }

  async reset(): Promise<void> {
    await this.prekeys.reset();
    try {
      await this.store.delete(DEVICE_KEY);
    } catch {
      // nothing more we can do
    }
  }
}
