import type { PublicUser, TokenPair } from '@pookie/shared';
import { isAuthRejected, SessionEndedError } from '../api/errors';
import type { KeyValueStore } from '../lib/kvStore';

export const SESSION_KEY = 'pookie.session';
/** Refresh a little early so a request does not start with a token that expires mid-flight. */
const EXPIRY_SKEW_MS = 30_000;

export interface StoredSession {
  accessToken: string;
  refreshToken: string;
  /** epoch ms, computed on this device from expiresIn */
  accessExpiresAt: number;
  /** server device id (what the access token carries) */
  serverDeviceId: string;
  /** snapshot so the app can open offline; refreshed from /api/auth/me */
  user: PublicUser;
}

export interface SessionManagerDeps {
  store: KeyValueStore;
  /** Unauthenticated POST /api/auth/refresh. Must throw ApiError on failure. */
  refreshRequest(refreshToken: string): Promise<TokenPair>;
  now?: () => number;
}

function parseSession(raw: string | null): StoredSession | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<StoredSession> | null;
    if (
      v &&
      typeof v.accessToken === 'string' &&
      typeof v.refreshToken === 'string' &&
      typeof v.accessExpiresAt === 'number' &&
      typeof v.serverDeviceId === 'string' &&
      v.user &&
      typeof v.user.id === 'string'
    ) {
      return v as StoredSession;
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Owns the tokens. THE rule (server rotates refresh tokens and treats reuse as theft):
 *  1. refresh is SINGLE-FLIGHT: any number of concurrent callers share ONE request;
 *  2. the new refresh token is written to SecureStore BEFORE anyone gets to use it;
 *  3. a lost refresh response is not retried with the same token (would look like theft). If the server
 *     rotated the token we lost, the next attempt gets a 401 and the session ends cleanly.
 */
export class SessionManager {
  private readonly deps: SessionManagerDeps;
  private cached: StoredSession | null | undefined;
  private inflight: Promise<StoredSession> | null = null;
  private readonly endedListeners = new Set<() => void>();

  constructor(deps: SessionManagerDeps) {
    this.deps = deps;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  async get(): Promise<StoredSession | null> {
    if (this.cached === undefined) {
      this.cached = parseSession(await this.deps.store.get(SESSION_KEY));
    }
    return this.cached;
  }

  /** Persist FIRST, then expose. Throws if the secure store write fails. */
  async set(session: StoredSession): Promise<void> {
    await this.deps.store.set(SESSION_KEY, JSON.stringify(session));
    this.cached = session;
  }

  async patchUser(user: PublicUser): Promise<void> {
    const current = await this.get();
    if (!current) return;
    await this.set({ ...current, user });
  }

  /** Forget the tokens (best effort on disk, always in memory). Does not notify listeners. */
  async clear(): Promise<void> {
    this.cached = null;
    try {
      await this.deps.store.delete(SESSION_KEY);
    } catch {
      // memory is already cleared; nothing more we can do
    }
  }

  /** The server (or a failed refresh) ended the session: clear and tell the app. */
  async end(): Promise<void> {
    await this.clear();
    for (const fn of [...this.endedListeners]) fn();
  }

  onEnded(listener: () => void): () => void {
    this.endedListeners.add(listener);
    return () => {
      this.endedListeners.delete(listener);
    };
  }

  /** A valid access token, refreshing first when it is (almost) expired. Throws SessionEndedError if there is no session. */
  async getFreshAccessToken(): Promise<string> {
    const s = await this.get();
    if (!s) throw new SessionEndedError();
    if (s.accessExpiresAt - EXPIRY_SKEW_MS > this.now()) return s.accessToken;
    return (await this.refresh()).accessToken;
  }

  /**
   * Single-flight refresh. `staleAccessToken` = the token the caller just got a 401 for; if the session has
   * already moved on to a newer token, we return it instead of rotating again.
   */
  refresh(staleAccessToken?: string): Promise<StoredSession> {
    if (this.inflight) return this.inflight;
    const run = this.doRefresh(staleAccessToken).finally(() => {
      this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  private async doRefresh(staleAccessToken: string | undefined): Promise<StoredSession> {
    const current = await this.get();
    if (!current) throw new SessionEndedError();
    if (staleAccessToken !== undefined && current.accessToken !== staleAccessToken) return current;

    let tokens: TokenPair;
    try {
      tokens = await this.deps.refreshRequest(current.refreshToken);
    } catch (err) {
      if (isAuthRejected(err)) {
        await this.end();
        throw new SessionEndedError();
      }
      throw err; // network / 5xx / 429: keep the session, the caller can try again later
    }

    const next: StoredSession = {
      ...current,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessExpiresAt: this.now() + tokens.expiresIn * 1000,
    };
    try {
      await this.set(next); // persisted before anyone can use it
    } catch {
      // The server already rotated the token and we could not save the new one: the old one is now useless.
      await this.end();
      throw new SessionEndedError();
    }
    return next;
  }
}
