import { describe, expect, it } from 'vitest';
import { PREKEY } from './constants';
import { isPrekeyAccepted, prekeyEnvelopeAd, spkSignedBytes } from './prekey';
import { envelopeSchema, registerDeviceSchema, rotatePrekeySchema } from './schemas';

const key32 = Buffer.alloc(32, 1).toString('base64');
const nonce24 = Buffer.alloc(24, 2).toString('base64');
const sig64 = Buffer.alloc(64, 3).toString('base64');
const uuid = '123e4567-e89b-42d3-a456-426614174000';

describe('spkSignedBytes', () => {
  it('is label, zero byte, big-endian id, public key', () => {
    const pk = new Uint8Array(32).fill(9);
    const b = spkSignedBytes(0x01020304, pk);
    expect(Buffer.from(b.slice(0, 13)).toString('utf8')).toBe('pookie-v1-spk');
    expect(Array.from(b.slice(13, 18))).toEqual([0, 1, 2, 3, 4]);
    expect(Array.from(b.slice(18))).toEqual(Array.from(pk));
    expect(b.length).toBe(13 + 1 + 4 + 32);
  });
  it('rejects an invalid id', () => {
    const pk = new Uint8Array(32);
    expect(() => spkSignedBytes(0, pk)).toThrow();
    expect(() => spkSignedBytes(1.5, pk)).toThrow();
    expect(() => spkSignedBytes(PREKEY.maxId + 1, pk)).toThrow();
    expect(spkSignedBytes(PREKEY.maxId, pk)[14]).toBe(255);
  });
});

describe('prekeyEnvelopeAd', () => {
  it('binds the prekey id', () => {
    expect(prekeyEnvelopeAd('a', 'b', 'c', 7)).not.toBe(prekeyEnvelopeAd('a', 'b', 'c', 8));
    expect(prekeyEnvelopeAd('a', 'b', 'c', 7)).toBe('abc\u0000spk7');
  });
});

describe('isPrekeyAccepted', () => {
  const now = new Date('2026-01-10T00:00:00Z');
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const device = { signedPrekey: { id: 5 }, retiredPrekeys: [{ id: 4, retiredAt: hoursAgo(23) }, { id: 3, retiredAt: hoursAgo(25) }] };
  it('accepts the current and a recently retired id only', () => {
    expect(isPrekeyAccepted(device, 5, now)).toBe(true);
    expect(isPrekeyAccepted(device, 4, now)).toBe(true);
    expect(isPrekeyAccepted(device, 3, now)).toBe(false);
    expect(isPrekeyAccepted(device, 99, now)).toBe(false);
    expect(isPrekeyAccepted({}, 1, now)).toBe(false);
  });
});

describe('prekey schemas', () => {
  const spk = { id: 1, publicKey: key32, signature: sig64 };
  it('envelope prekeyId is optional but must be a positive integer', () => {
    const env = { deviceId: uuid, ephemeralPublicKey: key32, nonce: nonce24, ciphertext: 'AAAA' };
    expect(envelopeSchema.safeParse(env).success).toBe(true);
    expect(envelopeSchema.safeParse({ ...env, prekeyId: 3 }).success).toBe(true);
    expect(envelopeSchema.safeParse({ ...env, prekeyId: 0 }).success).toBe(false);
    expect(envelopeSchema.safeParse({ ...env, prekeyId: 1.5 }).success).toBe(false);
  });
  it('rotate body needs exact key and signature sizes', () => {
    expect(rotatePrekeySchema.safeParse(spk).success).toBe(true);
    expect(rotatePrekeySchema.safeParse({ ...spk, publicKey: nonce24 }).success).toBe(false);
    expect(rotatePrekeySchema.safeParse({ ...spk, signature: key32 }).success).toBe(false);
  });
  it('registration accepts an optional signedPrekey', () => {
    const dev = { deviceId: uuid, name: 'P', platform: 'android', identityKey: key32, signingKey: key32, identityKeySignature: sig64 };
    expect(registerDeviceSchema.safeParse(dev).success).toBe(true);
    expect(registerDeviceSchema.safeParse({ ...dev, signedPrekey: spk }).success).toBe(true);
    expect(registerDeviceSchema.safeParse({ ...dev, signedPrekey: { ...spk, id: 0 } }).success).toBe(false);
  });
});
