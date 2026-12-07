import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PeerKeysRow } from '../db/database';
import { safetyQrPayload, type Sha512 } from '../crypto/safetyNumber';
import { computeNumber, deriveSafetyView, evaluateScan, keySetOf, showKeyChangeBanner } from './peerSafety';

const sha512: Sha512 = (d) => new Uint8Array(createHash('sha512').update(d).digest());
const key = (n: number) => Buffer.alloc(32, n).toString('base64');
const row = (over: Partial<PeerKeysRow> = {}): PeerKeysRow => ({
  userId: 'u',
  keySetJson: '[]',
  firstSeenAt: '2026-01-01T00:00:00Z',
  changedAt: null,
  acknowledged: 1,
  verifiedNumber: null,
  verifiedAt: null,
  ...over,
});
const N1 = '1'.repeat(60);
const N2 = '2'.repeat(60);

describe('peer safety state', () => {
  it('is verified only while the current number equals the confirmed one', () => {
    expect(deriveSafetyView(row({ verifiedNumber: N1, verifiedAt: 't' }), N1)).toMatchObject({ verified: true, verifiedAt: 't', verificationOutdated: false });
    expect(deriveSafetyView(row({ verifiedNumber: N1, verifiedAt: 't' }), N2)).toMatchObject({ verified: false, verifiedAt: null, verificationOutdated: true });
    expect(deriveSafetyView(row(), N1)).toMatchObject({ verified: false, verificationOutdated: false });
    expect(deriveSafetyView(null, N1).verified).toBe(false);
  });

  it('shows the banner only for an unacknowledged change', () => {
    expect(showKeyChangeBanner(null)).toBe(false);
    expect(showKeyChangeBanner(row())).toBe(false);
    expect(showKeyChangeBanner(row({ acknowledged: 0, changedAt: 't' }))).toBe(true);
  });

  it('scan: only an exact own number verifies', () => {
    expect(evaluateScan(safetyQrPayload(N1), N1)).toBe('match');
    expect(evaluateScan(safetyQrPayload(N2), N1)).toBe('mismatch');
    expect(evaluateScan('https://example.com', N1)).toBe('invalid');
    expect(evaluateScan('pookie-sn1:123', N1)).toBe('invalid');
  });

  it('key set is sorted and de-duplicated; number is symmetric', () => {
    expect(keySetOf([{ identityKey: key(3) }, { identityKey: key(1) }, { identityKey: key(3) }])).toEqual([key(1), key(3)]);
    const a = { userId: 'a'.repeat(24), devices: [{ identityKey: key(1) }] };
    const b = { userId: 'b'.repeat(24), devices: [{ identityKey: key(2) }, { identityKey: key(4) }] };
    expect(computeNumber(sha512, a, b)).toBe(computeNumber(sha512, b, a));
    expect(computeNumber(sha512, a, b)).toMatch(/^\d{60}$/);
  });
});
