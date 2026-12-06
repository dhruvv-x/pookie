export interface SessionRevokedEvent {
  userId: string;
  /** server-side device id (Mongo _id as hex) */
  deviceDbId: string;
}

type Listener = (event: SessionRevokedEvent) => void;
const listeners = new Set<Listener>();

/** Phase 3 registers a listener here that emits `session:revoked` to that device's socket room. */
export function onSessionRevoked(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitSessionRevoked(event: SessionRevokedEvent): void {
  for (const l of listeners) {
    try {
      l(event);
    } catch {
      // a broken listener must never block a logout
    }
  }
}
