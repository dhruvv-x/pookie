import type { KeyValueStore } from '../lib/kvStore';

/** SecureStore key of the local app-lock setting (docs/PROTOCOL.md section 22). */
export const APP_LOCK_KEY = 'pookie.applock.v1';

export const LOCK_TIMEOUTS = [0, 60, 300] as const;
export type LockTimeout = (typeof LOCK_TIMEOUTS)[number];
export const DEFAULT_LOCK_TIMEOUT: LockTimeout = 60;

export type LockAvailability = 'available' | 'no_hardware' | 'not_enrolled';
export type LockAuthResult = { success: true } | { success: false; reason: string };

/** The only things the controller needs from the OS: easy to fake in tests. */
export interface LockPlatform {
  availability(): Promise<LockAvailability>;
  /** Biometrics first, device PIN/passcode as fallback. Must resolve (never throw) with the outcome. */
  authenticate(promptMessage: string): Promise<LockAuthResult>;
  now(): number;
}

/** App-state events arriving this soon after a successful prompt belong to the prompt itself. */
const AUTH_SETTLE_MS = 1500;

export type AppStateName = 'active' | 'inactive' | 'background' | 'unknown' | 'extension';

export interface AppLockState {
  /** The saved setting has been read. Until then the UI must keep everything covered. */
  loaded: boolean;
  enabled: boolean;
  timeoutSec: LockTimeout;
  /** Authentication is required before the chats are shown. */
  locked: boolean;
  /** The app is not in the foreground (app switcher snapshot): hide everything. */
  covered: boolean;
  /** A system prompt opened by this controller is on screen. */
  authenticating: boolean;
  /** Increases every time the app becomes locked; the UI prompts once per value. */
  lockEpoch: number;
}

export type EnableResult = { ok: true } | { ok: false; reason: 'no_hardware' | 'not_enrolled' | 'auth_failed' };

interface StoredSetting {
  enabled: boolean;
  timeoutSec: LockTimeout;
}

const DEFAULT_SETTING: StoredSetting = { enabled: false, timeoutSec: DEFAULT_LOCK_TIMEOUT };

function isTimeout(v: unknown): v is LockTimeout {
  return typeof v === 'number' && (LOCK_TIMEOUTS as readonly number[]).includes(v);
}

/** Malformed or tampered data never throws: unknown timeout -> 60 s, anything else -> lock off. */
export function parseSetting(raw: string | null): StoredSetting {
  if (!raw) return { ...DEFAULT_SETTING };
  try {
    const v = JSON.parse(raw) as { enabled?: unknown; timeoutSec?: unknown } | null;
    if (!v || typeof v !== 'object') return { ...DEFAULT_SETTING };
    return {
      enabled: v.enabled === true,
      timeoutSec: isTimeout(v.timeoutSec) ? v.timeoutSec : DEFAULT_LOCK_TIMEOUT,
    };
  } catch {
    return { ...DEFAULT_SETTING };
  }
}

type Listener = () => void;

export class AppLockController {
  private state: AppLockState = {
    loaded: false,
    enabled: false,
    timeoutSec: DEFAULT_LOCK_TIMEOUT,
    locked: false,
    covered: true,
    authenticating: false,
    lockEpoch: 0,
  };
  private listeners = new Set<Listener>();
  /** Time of the first `background` event since the app was last active (null = not left). */
  private leftAt: number | null = null;
  /** Time of the last successful authentication: late OS app-state events right after a prompt must not re-lock. */
  private lastAuthAt = -Infinity;
  private loadPromise: Promise<void> | null = null;

  constructor(
    private readonly store: KeyValueStore,
    private readonly platform: LockPlatform,
  ) {}

  // --- observable state (useSyncExternalStore) ---
  getState = (): AppLockState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private set(patch: Partial<AppLockState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of [...this.listeners]) l();
  }

  private lock(): void {
    this.set({ locked: true, lockEpoch: this.state.lockEpoch + 1 });
  }

  private async save(setting: StoredSetting): Promise<void> {
    await this.store.set(APP_LOCK_KEY, JSON.stringify(setting));
  }

  /** Read the saved setting once (cold start). A lock that is on starts locked. */
  load(): Promise<void> {
    this.loadPromise ??= (async () => {
      let setting = { ...DEFAULT_SETTING };
      try {
        setting = parseSetting(await this.store.get(APP_LOCK_KEY));
      } catch {
        // unreadable store: behave as "lock off" rather than blocking the app forever
      }
      this.set({ loaded: true, enabled: setting.enabled, timeoutSec: setting.timeoutSec, covered: false });
      if (setting.enabled) this.lock();
    })();
    return this.loadPromise;
  }

  /** Feed React Native `AppState` changes here. */
  onAppState(next: AppStateName): void {
    if (!this.state.enabled || this.state.authenticating) return;
    if (next === 'active') {
      const left = this.leftAt;
      this.leftAt = null;
      const now = this.platform.now();
      if (left !== null && !this.state.locked && now - this.lastAuthAt > AUTH_SETTLE_MS && now - left >= this.state.timeoutSec * 1000) {
        this.lock();
      }
      this.set({ covered: false });
      return;
    }
    // inactive (iOS app switcher, dialogs) and background both hide the content; only `background` starts the clock.
    if (next === 'background' && this.leftAt === null) this.leftAt = this.platform.now();
    this.set({ covered: true });
  }

  /** Show the system prompt. Resolves true when the app is unlocked. */
  async unlock(): Promise<boolean> {
    if (!this.state.locked) return true;
    const ok = await this.runPrompt('Unlock POOKIE');
    if (ok) {
      this.leftAt = null;
      this.lastAuthAt = this.platform.now();
      this.set({ locked: false, covered: false });
    }
    return ok;
  }

  /** Turn the lock on. Needs hardware, an enrolled biometric/screen lock and one successful authentication. */
  async enable(): Promise<EnableResult> {
    await this.load();
    const availability = await this.platform.availability();
    if (availability !== 'available') return { ok: false, reason: availability };
    if (!(await this.runPrompt('Turn on app lock'))) return { ok: false, reason: 'auth_failed' };
    await this.save({ enabled: true, timeoutSec: this.state.timeoutSec });
    // The user just authenticated: do not lock them out of the screen they are looking at.
    this.leftAt = null;
    this.lastAuthAt = this.platform.now();
    this.set({ enabled: true, locked: false });
    return { ok: true };
  }

  /** Turn the lock off. Needs one successful authentication. */
  async disable(): Promise<boolean> {
    await this.load();
    if (!this.state.enabled) return true;
    if (!(await this.runPrompt('Turn off app lock'))) return false;
    await this.save({ enabled: false, timeoutSec: this.state.timeoutSec });
    this.leftAt = null;
    this.set({ enabled: false, locked: false, covered: false });
    return true;
  }

  async setTimeout(timeoutSec: LockTimeout): Promise<void> {
    await this.load();
    await this.save({ enabled: this.state.enabled, timeoutSec });
    this.set({ timeoutSec });
  }

  /** Sign-out: forget the setting so the next account on this phone starts with the lock off. */
  async reset(): Promise<void> {
    this.leftAt = null;
    try {
      await this.store.delete(APP_LOCK_KEY);
    } catch {
      // nothing to do: the signed-out UI does not depend on this
    }
    this.set({ enabled: false, locked: false, covered: false, timeoutSec: DEFAULT_LOCK_TIMEOUT });
  }

  private async runPrompt(message: string): Promise<boolean> {
    if (this.state.authenticating) return false;
    this.set({ authenticating: true });
    try {
      return (await this.platform.authenticate(message)).success;
    } catch {
      return false;
    } finally {
      this.set({ authenticating: false });
    }
  }
}
