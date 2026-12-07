export interface SessionRevokedEvent {
  userId: string;
  /** server-side device id (Mongo _id as hex) */
  deviceDbId: string;
  /** why it ended; the realtime layer defaults to 'logout' when missing */
  reason?: 'logout' | 'logout_all' | 'token_reuse';
}

type Listener = (event: SessionRevokedEvent) => void;
const listeners = new Set<Listener>();

/** The socket layer (realtime/sockets.ts) registers a listener that emits `session:revoked` to that device's room. */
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
