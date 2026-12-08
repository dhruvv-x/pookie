import { createHash, createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hmacSha256, sha256, sha512, withCompat, x25519 } from './cryptoCompat';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const fromHex = (h: string) => new Uint8Array(Buffer.from(h, 'hex'));
const u8 = (b: Buffer) => new Uint8Array(b);

describe('pure-JS fallbacks equal the real thing', () => {
  it('SHA-256 and SHA-512 match node:crypto for many lengths (block edges included)', () => {
    for (const n of [0, 1, 3, 55, 56, 63, 64, 65, 111, 112, 119, 120, 127, 128, 129, 200, 1000]) {
      const data = u8(randomBytes(n));
      expect(hex(sha256(data))).toBe(createHash('sha256').update(data).digest('hex'));
      expect(hex(sha512(data))).toBe(createHash('sha512').update(data).digest('hex'));
    }
    expect(hex(sha512(new TextEncoder().encode('abc')))).toBe(
      'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
    );
  });

  it('HMAC-SHA256 matches node:crypto for short, 32, 64 and long keys (the old code used a 64-byte salt)', () => {
    for (const kl of [1, 16, 32, 63, 64, 65, 100]) {
      const key = u8(randomBytes(kl));
      const msg = u8(randomBytes(77));
      expect(hex(hmacSha256(key, msg))).toBe(createHmac('sha256', key).update(msg).digest('hex'));
    }
  });

  it('X25519 passes the RFC 7748 vectors and the Diffie-Hellman agreement', async () => {
    expect(
      hex(
        x25519(
          fromHex('a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4'),
          fromHex('e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c'),
        ),
      ),
    ).toBe('c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552');
    type Box = { ready: Promise<void>; crypto_box_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array }; crypto_scalarmult(sk: Uint8Array, pk: Uint8Array): Uint8Array };
    const sodium = (await import('libsodium-wrappers')) as unknown as { default?: Box } & Box;
    const s = sodium.default ?? sodium;
    await s.ready;
    for (let i = 0; i < 5; i++) {
      const a = s.crypto_box_keypair();
      const b = s.crypto_box_keypair();
      const real = s.crypto_scalarmult(a.privateKey, b.publicKey);
      expect(hex(x25519(a.privateKey, b.publicKey))).toBe(hex(real));
      expect(hex(x25519(b.privateKey, a.publicKey))).toBe(hex(real));
    }
  });

  it('rejects an all-zero public key like libsodium', () => {
    expect(() => x25519(u8(randomBytes(32)), new Uint8Array(32))).toThrow();
  });
});

describe('withCompat', () => {
  it('fills only what is missing and never replaces a real function', () => {
    const real = () => new Uint8Array([1]);
    const sodium = withCompat({ crypto_hash: real, other: 5 } as Record<string, unknown>) as Record<string, (...args: Uint8Array[]) => Uint8Array>;
    expect(sodium.crypto_hash).toBe(real);
    expect((sodium as Record<string, unknown>).other).toBe(5);
    expect(typeof sodium.crypto_scalarmult).toBe('function');
    expect(hex(sodium.crypto_auth_hmacsha256!(new Uint8Array([1, 2]), new Uint8Array(40)))).toBe(createHmac('sha256', Buffer.alloc(40)).update(Buffer.from([1, 2])).digest('hex'));
    expect((sodium as Record<string, unknown>).nothing).toBeUndefined();
  });
});
