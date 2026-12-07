import { sortedKeySet, safetyNumber, parseSafetyQrPayload, type Sha512 } from '../crypto/safetyNumber';
import type { PeerKeysRow } from '../db/database';

/** What the verify screen and the chat banner need (PROTOCOL.md section 11). */
export interface SafetyView {
  number: string;
  verified: boolean;
  verifiedAt: string | null;
  /** The user verified once, but the number has changed since then. */
  verificationOutdated: boolean;
  changedAt: string | null;
}

/** Sorted, de-duplicated key set of a device list: the exact list stored in `peer_keys`. */
export function keySetOf(devices: Array<{ identityKey: string }>): string[] {
  return sortedKeySet(devices.map((d) => d.identityKey));
}

/** A chat counts as verified only while the CURRENT number equals the confirmed one. */
export function deriveSafetyView(row: PeerKeysRow | null, currentNumber: string): SafetyView {
  const confirmed = row?.verifiedNumber ?? null;
  return {
    number: currentNumber,
    verified: confirmed !== null && confirmed === currentNumber,
    verifiedAt: confirmed !== null && confirmed === currentNumber ? (row?.verifiedAt ?? null) : null,
    verificationOutdated: confirmed !== null && confirmed !== currentNumber,
    changedAt: row?.changedAt ?? null,
  };
}

/** The "Safety number changed" banner shows until the user opens the verify screen or dismisses it. */
export function showKeyChangeBanner(row: PeerKeysRow | null): boolean {
  return row !== null && row.acknowledged === 0;
}

export type ScanResult = 'match' | 'mismatch' | 'invalid';

/** Compares a scanned QR payload with the own safety number. Only an exact match verifies. */
export function evaluateScan(raw: string, ownNumber: string): ScanResult {
  const scanned = parseSafetyQrPayload(raw);
  if (!scanned) return 'invalid';
  return scanned === ownNumber ? 'match' : 'mismatch';
}

export interface DeviceKeys {
  identityKey: string;
}

/** Computes the 60-digit number for me and the peer from their device lists. */
export function computeNumber(
  sha512: Sha512,
  me: { userId: string; devices: DeviceKeys[] },
  peer: { userId: string; devices: DeviceKeys[] },
): string {
  return safetyNumber(
    sha512,
    { userId: me.userId, identityKeys: me.devices.map((d) => d.identityKey) },
    { userId: peer.userId, identityKeys: peer.devices.map((d) => d.identityKey) },
  );
}
