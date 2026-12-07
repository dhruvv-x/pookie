import { base64ToBytes } from '../lib/base64';

/** SHA-512 over bytes (libsodium `crypto_hash`). Injected so the logic is testable without the native module. */
export type Sha512 = (data: Uint8Array) => Uint8Array;

export interface SafetyParty {
  userId: string;
  /** base64 X25519 identity public keys of the user's ACTIVE devices */
  identityKeys: string[];
}

const ITERATIONS = 5200;
const encoder = new TextEncoder();
const PREFIX = encoder.encode('pookie-v1-safety');

export const SAFETY_QR_PREFIX = 'pookie-sn1:';

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/** Sorted (bytewise) and de-duplicated key set, as base64 strings. This exact list is what the app stores per peer. */
export function sortedKeySet(keysB64: string[]): string[] {
  const decoded = keysB64.map((b64) => ({ b64, bytes: base64ToBytes(b64) }));
  decoded.sort((x, y) => compareBytes(x.bytes, y.bytes));
  const out: string[] = [];
  let prev: Uint8Array | null = null;
  for (const d of decoded) {
    if (prev && compareBytes(prev, d.bytes) === 0) continue;
    out.push(d.b64);
    prev = d.bytes;
  }
  return out;
}

/** 30 digits for one user (PROTOCOL.md section 11). */
export function userFingerprint(sha512: Sha512, party: SafetyParty): string {
  const keys = sortedKeySet(party.identityKeys).map(base64ToBytes);
  const input = concat(encoder.encode(party.userId), new Uint8Array([0]), ...keys);
  let h = sha512(concat(PREFIX, input));
  for (let i = 1; i < ITERATIONS; i++) h = sha512(concat(h, input));
  let digits = '';
  for (let g = 0; g < 6; g++) {
    let v = 0;
    for (let j = 0; j < 5; j++) v = v * 256 + (h[g * 5 + j] ?? 0);
    digits += String(v % 100000).padStart(5, '0');
  }
  return digits;
}

/** 60 digits, identical for both people whichever side computes it. */
export function safetyNumber(sha512: Sha512, a: SafetyParty, b: SafetyParty): string {
  return [userFingerprint(sha512, a), userFingerprint(sha512, b)].sort().join('');
}

/** 12 groups of 5 digits for display. */
export function formatSafetyNumber(n: string): string[] {
  return n.match(/.{1,5}/g) ?? [];
}

export function safetyQrPayload(n: string): string {
  return `${SAFETY_QR_PREFIX}${n}`;
}

/** The 60 digits of a scanned QR payload, or null when it is not a POOKIE safety QR. */
export function parseSafetyQrPayload(raw: string): string | null {
  const m = /^pookie-sn1:(\d{60})$/.exec(raw.trim());
  return m ? (m[1] ?? null) : null;
}
