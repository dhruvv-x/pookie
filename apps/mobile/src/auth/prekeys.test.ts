import { PREKEY, spkSignedBytes } from '@pookie/shared';
import { describe, expect, it } from 'vitest';
import { base64ToBytes } from '../lib/base64';
import { createMemoryStore } from '../lib/kvStore';
import { makeFakeSodium } from '../testing/helpers';
import type { DeviceIdentity } from './deviceCrypto';
import {
  PREKEY_KEY,
  PrekeyStore,
  checkPrekeyDowngrade,
  findPrekey,
  isRotationDue,
  newPrekeyRecord,
  parsePrekeyState,
  promotePending,
  purgeRetired,
  type PrekeyState,
} from './prekeys';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 1);
const identity = { signingSecretKey: Buffer.alloc(64, 1).toString('base64') } as DeviceIdentity;

function rec(id: number, createdAt: number, retiredAt?: number) {
  return { ...newPrekeyRecord(makeFakeSodium(), identity.signingSecretKey, id, createdAt), ...(retiredAt !== undefined ? { retiredAt } : {}) };
}

describe('prekey rules (PROTOCOL 26.5, 26.6)', () => {
  it('rotation is due after rotateDays', () => {
    const s: PrekeyState = { current: rec(1, T0), retired: [] };
    expect(isRotationDue(s, T0 + PREKEY.rotateDays * DAY - 1)).toBe(false);
    expect(isRotationDue(s, T0 + PREKEY.rotateDays * DAY)).toBe(true);
  });

  it('promote keeps the old key as retired, and every key stays findable', () => {
    const s: PrekeyState = { current: rec(1, T0), pending: rec(2, T0 + 7 * DAY), retired: [] };
    expect(findPrekey(s, 2)?.id).toBe(2); // pending can already decrypt
    const p = promotePending(s, T0 + 7 * DAY);
    expect(p.current.id).toBe(2);
    expect(p.pending).toBeUndefined();
    expect(p.retired.map((r) => [r.id, r.retiredAt])).toEqual([[1, T0 + 7 * DAY]]);
    expect(findPrekey(p, 1)?.id).toBe(1);
    expect(findPrekey(p, 9)).toBeNull();
  });

  it('a retired key is deleted only when the sync STARTED more than 25 h after retirement', () => {
    const retiredAt = T0;
    const s: PrekeyState = { current: rec(2, T0), retired: [rec(1, T0 - 7 * DAY, retiredAt)] };
    const limit = PREKEY.deleteAfterSeconds * 1000;
    expect(purgeRetired(s, retiredAt + limit).retired).toHaveLength(1); // exactly 25 h: not yet
    expect(purgeRetired(s, retiredAt + limit - 1).retired).toHaveLength(1); // sync started too early
    expect(purgeRetired(s, retiredAt + limit + 1).retired).toHaveLength(0);
  });

  it('downgrade: a device seen with a prekey and later listed without one is an offender', () => {
    const a = checkPrekeyDowngrade([], [{ deviceId: 'd1', signedPrekey: { id: 1 } }, { deviceId: 'd2' }]);
    expect(a.offenders).toEqual([]);
    expect(a.seen).toEqual(['d1']);
    const b = checkPrekeyDowngrade(a.seen, [{ deviceId: 'd1' }, { deviceId: 'd2' }]);
    expect(b.offenders).toEqual(['d1']); // d2 never had one: old app, fine
  });

  it('signs the prekey with the exact bytes of section 26.1', () => {
    const r = rec(3, T0);
    expect(base64ToBytes(r.signature)).toHaveLength(64);
    expect(spkSignedBytes(3, base64ToBytes(r.publicKey))).toHaveLength(13 + 1 + 4 + 32);
  });

  it('parsePrekeyState rejects garbage and drops a pending id that is not newer', () => {
    expect(parsePrekeyState(null)).toBeNull();
    expect(parsePrekeyState('{}')).toBeNull();
    expect(parsePrekeyState('nope')).toBeNull();
    const s: PrekeyState = { current: rec(2, T0), pending: rec(2, T0), retired: [] };
    expect(parsePrekeyState(JSON.stringify(s))?.pending).toBeUndefined();
  });
});

describe('PrekeyStore', () => {
  const sodium = async () => makeFakeSodium();

  it('creates id 1 once and keeps it', async () => {
    const store = createMemoryStore();
    const ps = new PrekeyStore(store, sodium);
    const a = await ps.getOrCreateCurrent(identity, T0);
    const b = await new PrekeyStore(store, sodium).getOrCreateCurrent(identity, T0 + DAY);
    expect(a.id).toBe(1);
    expect(b).toEqual(a);
  });

  it('does not rotate before 7 days, rotates after, uploads only public data', async () => {
    const store = createMemoryStore();
    const ps = new PrekeyStore(store, sodium);
    const first = await ps.getOrCreateCurrent(identity, T0);
    const uploads: unknown[] = [];
    expect(await ps.rotateIfDue(identity, async (p) => void uploads.push(p), T0 + 6 * DAY)).toBe(false);
    expect(await ps.rotateIfDue(identity, async (p) => void uploads.push(p), T0 + 7 * DAY)).toBe(true);
    expect(uploads).toHaveLength(1);
    const up = uploads[0] as { id: number; publicKey: string };
    expect(up.id).toBe(2);
    const state = parsePrekeyState(await store.get(PREKEY_KEY)) as PrekeyState;
    expect(JSON.stringify(uploads[0]).includes(state.current.secretKey)).toBe(false);
    expect(state.retired.map((r) => r.id)).toEqual([1]);
    expect(await ps.find(1)).not.toBeNull();
    expect(first.id).toBe(1);
  });

  it('a failed upload keeps the old key current, keeps the new secret as pending, and the retry reuses it', async () => {
    const store = createMemoryStore();
    const ps = new PrekeyStore(store, sodium);
    await ps.getOrCreateCurrent(identity, T0);
    await expect(ps.rotateIfDue(identity, async () => Promise.reject(new Error('offline')), T0 + 8 * DAY)).rejects.toThrow('offline');
    const mid = parsePrekeyState(await store.get(PREKEY_KEY)) as PrekeyState;
    expect(mid.current.id).toBe(1);
    expect(mid.pending?.id).toBe(2);
    expect(await ps.find(2)).not.toBeNull(); // a message to the new key can already be opened
    const seen: number[] = [];
    expect(await ps.rotateIfDue(identity, async (p) => void seen.push(p.publicKey.length), T0 + 8 * DAY + 1000)).toBe(true);
    const done = parsePrekeyState(await store.get(PREKEY_KEY)) as PrekeyState;
    expect(done.current.publicKey).toBe(mid.pending?.publicKey);
  });

  it('purge removes only old retired keys, reset wipes everything', async () => {
    const store = createMemoryStore();
    const ps = new PrekeyStore(store, sodium);
    await ps.getOrCreateCurrent(identity, T0);
    await ps.rotateIfDue(identity, async () => undefined, T0 + 7 * DAY);
    await ps.purge(T0 + 7 * DAY + 3_600_000);
    expect(await ps.find(1)).not.toBeNull();
    await ps.purge(T0 + 7 * DAY + PREKEY.deleteAfterSeconds * 1000 + 1);
    expect(await ps.find(1)).toBeNull();
    expect(await ps.find(2)).not.toBeNull();
    await ps.reset();
    expect(await store.get(PREKEY_KEY)).toBeNull();
    expect(await ps.find(2)).toBeNull();
  });
});
