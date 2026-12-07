import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  formatSafetyNumber,
  parseSafetyQrPayload,
  safetyNumber,
  safetyQrPayload,
  sortedKeySet,
  userFingerprint,
  type Sha512,
} from './safetyNumber';

const sha512: Sha512 = (data) => new Uint8Array(createHash('sha512').update(data).digest());
const key = (n: number) => Buffer.alloc(32, n).toString('base64');
const A = 'a'.repeat(24);
const B = 'b'.repeat(24);

describe('safety numbers (PROTOCOL.md section 11)', () => {
  it('matches the reference vector of the spec', () => {
    // computed with an independent implementation of the spec (node:crypto + BigInt)
    expect(userFingerprint(sha512, { userId: A, identityKeys: [key(1), key(2)] })).toBe('995117220795430126599454996133');
    expect(userFingerprint(sha512, { userId: B, identityKeys: [key(3)] })).toBe('405665782357988452272387689130');
    expect(safetyNumber(sha512, { userId: A, identityKeys: [key(1), key(2)] }, { userId: B, identityKeys: [key(3)] })).toBe(
      '405665782357988452272387689130995117220795430126599454996133',
    );
  });

  it('is the same for both people and has 60 digits', () => {
    const a = { userId: A, identityKeys: [key(1)] };
    const b = { userId: B, identityKeys: [key(2)] };
    const n = safetyNumber(sha512, a, b);
    expect(n).toMatch(/^\d{60}$/);
    expect(safetyNumber(sha512, b, a)).toBe(n);
    expect(formatSafetyNumber(n)).toHaveLength(12);
    expect(formatSafetyNumber(n).join('')).toBe(n);
  });

  it('does not depend on key order or duplicates', () => {
    const one = userFingerprint(sha512, { userId: A, identityKeys: [key(5), key(1), key(3)] });
    expect(userFingerprint(sha512, { userId: A, identityKeys: [key(3), key(5), key(1), key(1)] })).toBe(one);
    expect(sortedKeySet([key(9), key(2), key(9)])).toEqual([key(2), key(9)]);
  });

  it('changes when a device is added or removed, or the user id differs', () => {
    const base = userFingerprint(sha512, { userId: A, identityKeys: [key(1)] });
    expect(userFingerprint(sha512, { userId: A, identityKeys: [key(1), key(2)] })).not.toBe(base);
    expect(userFingerprint(sha512, { userId: A, identityKeys: [key(2)] })).not.toBe(base);
    expect(userFingerprint(sha512, { userId: B, identityKeys: [key(1)] })).not.toBe(base);
  });

  it('QR payload round-trips and rejects anything else', () => {
    const n = '1234567890'.repeat(6);
    expect(safetyQrPayload(n)).toBe(`pookie-sn1:${n}`);
    expect(parseSafetyQrPayload(safetyQrPayload(n))).toBe(n);
    expect(parseSafetyQrPayload(` ${safetyQrPayload(n)}\n`)).toBe(n);
    expect(parseSafetyQrPayload('pookie-sn1:123')).toBeNull();
    expect(parseSafetyQrPayload(`other:${n}`)).toBeNull();
    expect(parseSafetyQrPayload(`pookie-sn1:${n}0`)).toBeNull();
  });
});
