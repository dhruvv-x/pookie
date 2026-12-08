/**
 * Fills in libsodium functions that the phone's native module (react-native-libsodium) does not export:
 * `crypto_scalarmult` (raw X25519), `crypto_auth_hmacsha256` (HMAC-SHA256, any key length) and `crypto_hash` (SHA-512).
 * The results are bit-for-bit the same as libsodium's, so nothing on the wire changes (docs/PROTOCOL.md sections 3, 5, 11).
 * When the native module DOES have a function, it is used and none of this code runs.
 *
 * Limits (also written in docs/PROTOCOL.md section 13): the pure-JS X25519 uses BigInt and is not constant time. It only
 * runs on this phone, on keys that never leave it, so an attacker would need to time code on the phone itself.
 */

// ---- constants, derived at first use (fractional parts of square / cube roots of the first primes) -------------------

function primes(n: number): number[] {
  const out: number[] = [];
  for (let c = 2; out.length < n; c++) if (out.every((p) => c % p !== 0)) out.push(c);
  return out;
}

function iroot(n: bigint, k: bigint): bigint {
  let x = 1n << (BigInt(n.toString(2).length) / k + 1n);
  for (;;) {
    const y = ((k - 1n) * x + n / x ** (k - 1n)) / k;
    if (y >= x) return x;
    x = y;
  }
}

let tables: { k256: number[]; h256: number[]; k512: number[]; h512: number[] } | null = null;
function getTables() {
  if (tables) return tables;
  const p = primes(80);
  const m32 = (1n << 32n) - 1n;
  const m64 = (1n << 64n) - 1n;
  const k256 = p.slice(0, 64).map((x) => Number(iroot(BigInt(x) << 96n, 3n) & m32));
  const h256 = p.slice(0, 8).map((x) => Number(iroot(BigInt(x) << 64n, 2n) & m32));
  const k512: number[] = [];
  for (const x of p) {
    const v = iroot(BigInt(x) << 192n, 3n) & m64;
    k512.push(Number(v >> 32n), Number(v & m32));
  }
  const h512: number[] = [];
  for (const x of p.slice(0, 8)) {
    const v = iroot(BigInt(x) << 128n, 2n) & m64;
    h512.push(Number(v >> 32n), Number(v & m32));
  }
  tables = { k256, h256, k512, h512 };
  return tables;
}

// ---- SHA-256 -------------------------------------------------------------------------------------------------------

const rotr32 = (x: number, n: number) => (x >>> n) | (x << (32 - n));

export function sha256(data: Uint8Array): Uint8Array {
  const { k256, h256 } = getTables();
  const h = Int32Array.from(h256);
  const len = data.length;
  const total = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(total);
  buf.set(data);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, Math.floor(len / 0x20000000));
  view.setUint32(total - 4, (len << 3) >>> 0);
  const w = new Int32Array(64);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getInt32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15] as number;
      const b = w[i - 2] as number;
      const s0 = rotr32(a, 7) ^ rotr32(a, 18) ^ (a >>> 3);
      const s1 = rotr32(b, 17) ^ rotr32(b, 19) ^ (b >>> 10);
      w[i] = ((w[i - 16] as number) + s0 + (w[i - 7] as number) + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h as unknown as number[] as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) + ((e & f) ^ (~e & g)) + (k256[i] as number) + (w[i] as number)) | 0;
      const t2 = ((rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    const add = [a, b, c, d, e, f, g, hh];
    for (let i = 0; i < 8; i++) h[i] = ((h[i] as number) + (add[i] as number)) | 0;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setInt32(i * 4, h[i] as number);
  return out;
}

// ---- SHA-512 (32-bit halves, so 5200 iterations of the safety number stay fast) --------------------------------------

export function sha512(data: Uint8Array): Uint8Array {
  const { k512, h512 } = getTables();
  const H = Array.from(h512); // hi, lo pairs
  const len = data.length;
  const total = ((len + 17 + 127) >> 7) << 7;
  const buf = new Uint8Array(total);
  buf.set(data);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, Math.floor(len / 0x20000000));
  view.setUint32(total - 4, (len << 3) >>> 0);
  const W = new Array<number>(160).fill(0);
  const add = (...parts: number[]): [number, number] => {
    // parts are hi0, lo0, hi1, lo1, ...
    let lo = 0;
    let hi = 0;
    for (let i = 0; i < parts.length; i += 2) {
      hi += parts[i] as number;
      lo += parts[i + 1] as number;
    }
    hi += Math.floor(lo / 4294967296);
    return [hi >>> 0, lo >>> 0];
  };
  // 64-bit rotate right by n: below 32 stays in the same halves, from 32 on the halves swap first
  const rot = (h: number, l: number, n: number): [number, number] => {
    if (n < 32) return [((h >>> n) | (l << (32 - n))) >>> 0, ((l >>> n) | (h << (32 - n))) >>> 0];
    const m = n - 32;
    if (m === 0) return [l >>> 0, h >>> 0];
    return [((l >>> m) | (h << (32 - m))) >>> 0, ((h >>> m) | (l << (32 - m))) >>> 0];
  };
  const shr = (h: number, l: number, n: number): [number, number] => [h >>> n, ((l >>> n) | (h << (32 - n))) >>> 0];
  const xor3 = (a: [number, number], b: [number, number], c: [number, number]): [number, number] => [(a[0] ^ b[0] ^ c[0]) >>> 0, (a[1] ^ b[1] ^ c[1]) >>> 0];

  for (let off = 0; off < total; off += 128) {
    for (let i = 0; i < 32; i++) W[i] = view.getUint32(off + i * 4);
    for (let t = 16; t < 80; t++) {
      const h15 = W[(t - 15) * 2] as number;
      const l15 = W[(t - 15) * 2 + 1] as number;
      const h2 = W[(t - 2) * 2] as number;
      const l2 = W[(t - 2) * 2 + 1] as number;
      const s0 = xor3(rot(h15, l15, 1), rot(h15, l15, 8), shr(h15, l15, 7));
      const s1 = xor3(rot(h2, l2, 19), rot(h2, l2, 61), shr(h2, l2, 6));
      const r = add(W[(t - 16) * 2] as number, W[(t - 16) * 2 + 1] as number, s0[0], s0[1], W[(t - 7) * 2] as number, W[(t - 7) * 2 + 1] as number, s1[0], s1[1]);
      W[t * 2] = r[0];
      W[t * 2 + 1] = r[1];
    }
    let v = H.slice(); // a..h as hi/lo pairs
    for (let t = 0; t < 80; t++) {
      const eh = v[8] as number, el = v[9] as number;
      const ah = v[0] as number, al = v[1] as number;
      const S1 = xor3(rot(eh, el, 14), rot(eh, el, 18), rot(eh, el, 41));
      const ch: [number, number] = [((eh & (v[10] as number)) ^ (~eh & (v[12] as number))) >>> 0, ((el & (v[11] as number)) ^ (~el & (v[13] as number))) >>> 0];
      const t1 = add(v[14] as number, v[15] as number, S1[0], S1[1], ch[0], ch[1], k512[t * 2] as number, k512[t * 2 + 1] as number, W[t * 2] as number, W[t * 2 + 1] as number);
      const S0 = xor3(rot(ah, al, 28), rot(ah, al, 34), rot(ah, al, 39));
      const maj: [number, number] = [
        ((ah & (v[2] as number)) ^ (ah & (v[4] as number)) ^ ((v[2] as number) & (v[4] as number))) >>> 0,
        ((al & (v[3] as number)) ^ (al & (v[5] as number)) ^ ((v[3] as number) & (v[5] as number))) >>> 0,
      ];
      const t2 = add(S0[0], S0[1], maj[0], maj[1]);
      const newE = add(v[6] as number, v[7] as number, t1[0], t1[1]);
      const newA = add(t1[0], t1[1], t2[0], t2[1]);
      v = [newA[0], newA[1], v[0] as number, v[1] as number, v[2] as number, v[3] as number, v[4] as number, v[5] as number, newE[0], newE[1], v[8] as number, v[9] as number, v[10] as number, v[11] as number, v[12] as number, v[13] as number];
    }
    for (let i = 0; i < 16; i += 2) {
      const r = add(H[i] as number, H[i + 1] as number, v[i] as number, v[i + 1] as number);
      H[i] = r[0];
      H[i + 1] = r[1];
    }
  }
  const out = new Uint8Array(64);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 16; i++) ov.setUint32(i * 4, H[i] as number);
  return out;
}

// ---- HMAC-SHA256 (standard RFC 2104, any key length) -------------------------------------------------------------------

export function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  let k = key;
  if (k.length > 64) k = sha256(k);
  const ipad = new Uint8Array(64 + message.length);
  const opad = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    const kb = i < k.length ? (k[i] as number) : 0;
    ipad[i] = kb ^ 0x36;
    opad[i] = kb ^ 0x5c;
  }
  ipad.set(message, 64);
  opad.set(sha256(ipad), 64);
  return sha256(opad);
}

// ---- X25519 (RFC 7748, BigInt Montgomery ladder) ---------------------------------------------------------------------

const P = (1n << 255n) - 19n;
const A24 = 121665n;
const mod = (a: bigint) => ((a % P) + P) % P;

function modPow(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = mod(base);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return result;
}

function leToBigInt(bytes: Uint8Array): bigint {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i] as number);
  return n;
}

export function x25519(secretKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  if (secretKey.length !== 32 || publicKey.length !== 32) throw new Error('x25519: keys must be 32 bytes');
  const sk = Uint8Array.from(secretKey);
  sk[0] = (sk[0] as number) & 248;
  sk[31] = ((sk[31] as number) & 127) | 64;
  const k = leToBigInt(sk);
  const u = Uint8Array.from(publicKey);
  u[31] = (u[31] as number) & 127;
  const x1 = mod(leToBigInt(u));
  let x2 = 1n;
  let z2 = 0n;
  let x3 = x1;
  let z3 = 1n;
  let swap = 0n;
  for (let t = 254n; t >= 0n; t--) {
    const kt = (k >> t) & 1n;
    swap ^= kt;
    if (swap) [x2, x3, z2, z3] = [x3, x2, z3, z2];
    swap = kt;
    const a = x2 + z2;
    const aa = (a * a) % P;
    const b = mod(x2 - z2);
    const bb = (b * b) % P;
    const e = mod(aa - bb);
    const c = x3 + z3;
    const d = mod(x3 - z3);
    const da = (d * a) % P;
    const cb = (c * b) % P;
    const s = da + cb;
    const df = mod(da - cb);
    x3 = (s * s) % P;
    z3 = (x1 * ((df * df) % P)) % P;
    x2 = (aa * bb) % P;
    z2 = (e * ((aa + A24 * e) % P)) % P;
  }
  if (swap) {
    x2 = x3;
    z2 = z3;
  }
  const result = (x2 * modPow(z2, P - 2n)) % P;
  const out = new Uint8Array(32);
  let r = result;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(r & 0xffn);
    r >>= 8n;
  }
  // same rule as libsodium: a shared secret of all zeros means a low-order public key
  if (out.every((x) => x === 0)) throw new Error('x25519: invalid public key');
  return out;
}

// ---- wiring ------------------------------------------------------------------------------------------------------------

const FALLBACKS: Record<string, unknown> = {
  crypto_scalarmult: (sk: Uint8Array, pk: Uint8Array) => x25519(sk, pk),
  // libsodium's argument order: (message, key)
  crypto_auth_hmacsha256: (message: Uint8Array, key: Uint8Array) => hmacSha256(key, message),
  crypto_hash: (data: Uint8Array) => sha512(data),
};

/** The same sodium object, with the three functions above supplied when the real one does not have them. */
export function withCompat<T extends object>(sodium: T): T {
  return new Proxy(sodium, {
    get(target, prop, receiver) {
      const real = Reflect.get(target, prop, receiver) as unknown;
      if (typeof real === 'function') return real;
      if (typeof prop === 'string' && prop in FALLBACKS) return FALLBACKS[prop];
      return real;
    },
  });
}
