import { PREKEY, spkSignedBytes, type SignedPrekey } from '@pookie/shared';
import { base64ToBytes, bytesToBase64 } from '../lib/base64';
import type { KeyValueStore } from '../lib/kvStore';
import type { DeviceIdentity, SodiumApi } from './deviceCrypto';

/**
 * Rotating signed prekeys on the phone (docs/PROTOCOL.md section 26).
 * The private halves live in SecureStore next to the device identity and are wiped with it.
 */
export const PREKEY_KEY = 'pookie.prekeys';

export interface PrekeyRecord {
  id: number;
  publicKey: string;
  secretKey: string;
  /** Ed25519 signature over `spkSignedBytes(id, publicKey)`, made once with the device signing key */
  signature: string;
  /** ms since epoch */
  createdAt: number;
  /** ms since epoch; set when a newer prekey replaced this one */
  retiredAt?: number;
}

export interface PrekeyState {
  current: PrekeyRecord;
  /** created and saved BEFORE the upload, so a crash between upload and save can never lose a private key */
  pending?: PrekeyRecord;
  retired: PrekeyRecord[];
}

export function toPublicPrekey(r: PrekeyRecord): SignedPrekey {
  return { id: r.id, publicKey: r.publicKey, signature: r.signature };
}

export function newPrekeyRecord(sodium: SodiumApi, signingSecretKey: string, id: number, now: number): PrekeyRecord {
  const kp = sodium.crypto_box_keypair();
  const signature = sodium.crypto_sign_detached(spkSignedBytes(id, kp.publicKey), base64ToBytes(signingSecretKey));
  return {
    id,
    publicKey: bytesToBase64(kp.publicKey),
    secretKey: bytesToBase64(kp.privateKey),
    signature: bytesToBase64(signature),
    createdAt: now,
  };
}

/** Section 26.5: the current prekey is `rotateDays` old. */
export function isRotationDue(state: PrekeyState, now: number): boolean {
  return now - state.current.createdAt >= PREKEY.rotateDays * 86_400_000;
}

/** Current, pending and retired private keys are all usable for decrypting. */
export function findPrekey(state: PrekeyState, id: number): PrekeyRecord | null {
  if (state.current.id === id) return state.current;
  if (state.pending?.id === id) return state.pending;
  return state.retired.find((r) => r.id === id) ?? null;
}

/** The upload worked (or the server already had it): the pending key becomes current, the old one is retired. */
export function promotePending(state: PrekeyState, now: number): PrekeyState {
  if (!state.pending) return state;
  return { current: state.pending, retired: [...state.retired, { ...state.current, retiredAt: now }] };
}

/**
 * Section 26.5: a retired private key is deleted only when (a) more than `deleteAfterSeconds` passed since it was retired
 * AND (b) the inbox sync that just finished STARTED after that moment. `syncStartedAt` is the start of that sync.
 */
export function purgeRetired(state: PrekeyState, syncStartedAt: number): PrekeyState {
  const keep = state.retired.filter((r) => r.retiredAt === undefined || syncStartedAt - r.retiredAt <= PREKEY.deleteAfterSeconds * 1000);
  return keep.length === state.retired.length ? state : { ...state, retired: keep };
}

/**
 * Section 26.6 downgrade protection. `seen` = device uuids that were once listed WITH a prekey.
 * Returns the devices that are listed without one although they had one before, and the updated `seen` list.
 */
export function checkPrekeyDowngrade(
  seen: ReadonlyArray<string>,
  targets: ReadonlyArray<{ deviceId: string; signedPrekey?: unknown }>,
): { offenders: string[]; seen: string[] } {
  const known = new Set(seen);
  const offenders: string[] = [];
  for (const t of targets) {
    if (t.signedPrekey) known.add(t.deviceId);
    else if (known.has(t.deviceId)) offenders.push(t.deviceId);
  }
  return { offenders, seen: [...known] };
}

function isRecord(v: unknown, requireRetired: boolean): v is PrekeyRecord {
  if (!v || typeof v !== 'object') return false;
  const r = v as Partial<PrekeyRecord>;
  const okKey = (s: unknown, bytes: number) => typeof s === 'string' && base64ToBytes(s).length === bytes;
  try {
    return (
      Number.isInteger(r.id) &&
      (r.id as number) >= 1 &&
      okKey(r.publicKey, 32) &&
      okKey(r.secretKey, 32) &&
      okKey(r.signature, 64) &&
      typeof r.createdAt === 'number' &&
      (!requireRetired || typeof r.retiredAt === 'number')
    );
  } catch {
    return false;
  }
}

/** Defensive parse of what SecureStore returns. null = nothing usable. */
export function parsePrekeyState(raw: string | null): PrekeyState | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { current?: unknown; pending?: unknown; retired?: unknown } | null;
    if (!v || !isRecord(v.current, false)) return null;
    const retired = Array.isArray(v.retired) ? v.retired.filter((r): r is PrekeyRecord => isRecord(r, true)) : [];
    const out: PrekeyState = { current: v.current, retired };
    if (v.pending !== undefined && isRecord(v.pending, false) && v.pending.id > v.current.id) out.pending = v.pending;
    return out;
  } catch {
    return null;
  }
}

/** Reads and writes the prekey state. Changes run one after another. */
export class PrekeyStore {
  private readonly store: KeyValueStore;
  private readonly getSodium: () => Promise<SodiumApi>;
  private cache: PrekeyState | null | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(store: KeyValueStore, getSodium: () => Promise<SodiumApi>) {
    this.store = store;
    this.getSodium = getSodium;
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async load(): Promise<PrekeyState | null> {
    if (this.cache === undefined) this.cache = parsePrekeyState(await this.store.get(PREKEY_KEY));
    return this.cache;
  }

  private async save(state: PrekeyState): Promise<void> {
    await this.store.set(PREKEY_KEY, JSON.stringify(state));
    this.cache = state;
  }

  /** The prekey to put into the login / register request: the current one, created (id 1) on first use. */
  getOrCreateCurrent(identity: DeviceIdentity, now: number = Date.now()): Promise<SignedPrekey> {
    return this.run(async () => {
      const existing = await this.load();
      if (existing) return toPublicPrekey(existing.current);
      const created = newPrekeyRecord(await this.getSodium(), identity.signingSecretKey, 1, now);
      await this.save({ current: created, retired: [] });
      return toPublicPrekey(created);
    });
  }

  /** Private key for an incoming v2 envelope, or null (unknown id: the usual "cannot decrypt" placeholder). */
  find(id: number): Promise<{ publicKey: string; secretKey: string } | null> {
    return this.run(async () => {
      const s = await this.load();
      const r = s ? findPrekey(s, id) : null;
      return r ? { publicKey: r.publicKey, secretKey: r.secretKey } : null;
    });
  }

  /**
   * Rotates when due (or finishes an earlier rotation whose upload was not confirmed). `upload` sends the public part to
   * `PUT /api/devices/me/prekey` and returns normally when the server has it (including "id already used").
   * Returns true when a rotation completed.
   */
  rotateIfDue(identity: DeviceIdentity, upload: (p: SignedPrekey) => Promise<void>, now: number = Date.now()): Promise<boolean> {
    return this.run(async () => {
      let state = await this.load();
      if (!state) return false; // no prekey yet: registration creates id 1
      if (!state.pending) {
        if (!isRotationDue(state, now)) return false;
        const rec = newPrekeyRecord(await this.getSodium(), identity.signingSecretKey, state.current.id + 1, now);
        state = { ...state, pending: rec };
        await this.save(state);
      }
      await upload(toPublicPrekey(state.pending as PrekeyRecord));
      await this.save(promotePending(state, now));
      return true;
    });
  }

  /** After an inbox sync that started at `syncStartedAt` finished with hasMore = false (section 26.5). */
  purge(syncStartedAt: number): Promise<void> {
    return this.run(async () => {
      const s = await this.load();
      if (!s) return;
      const next = purgeRetired(s, syncStartedAt);
      if (next !== s) await this.save(next);
    });
  }

  /** Logout / wipe: every prekey private key is deleted (section 26.5). */
  async reset(): Promise<void> {
    this.cache = undefined;
    try {
      await this.store.delete(PREKEY_KEY);
    } catch {
      // nothing more we can do
    }
    this.cache = null;
  }
}
