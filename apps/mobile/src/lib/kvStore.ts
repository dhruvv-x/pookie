/** Minimal async key-value interface. The app uses SecureStore; tests use the in-memory version. */
export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export function createMemoryStore(
  initial: Record<string, string> = {},
): KeyValueStore & { snapshot(): Record<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    async get(key) {
      return data.get(key) ?? null;
    },
    async set(key, value) {
      data.set(key, value);
    },
    async delete(key) {
      data.delete(key);
    },
    snapshot() {
      return Object.fromEntries(data);
    },
  };
}
