import { describe, expect, it } from 'vitest';
import {
  envelopeSchema,
  objectIdSchema,
  registerDeviceSchema,
  sendDirectMessageSchema,
} from './schemas';

const key32 = Buffer.alloc(32, 1).toString('base64');
const nonce24 = Buffer.alloc(24, 2).toString('base64');
const sig64 = Buffer.alloc(64, 3).toString('base64');
const uuid = '123e4567-e89b-42d3-a456-426614174000';

describe('shared schemas', () => {
  it('accepts a valid ObjectId and rejects junk', () => {
    expect(objectIdSchema.safeParse('507f1f77bcf86cd799439011').success).toBe(true);
    expect(objectIdSchema.safeParse('not-an-id').success).toBe(false);
    expect(objectIdSchema.safeParse('507f1f77bcf86cd79943901z').success).toBe(false);
  });

  it('validates an envelope and enforces key/nonce sizes', () => {
    const good = { deviceId: uuid, ephemeralPublicKey: key32, nonce: nonce24, ciphertext: 'AAAA' };
    expect(envelopeSchema.safeParse(good).success).toBe(true);
    expect(envelopeSchema.safeParse({ ...good, nonce: key32 }).success).toBe(false);
    expect(envelopeSchema.safeParse({ ...good, ephemeralPublicKey: nonce24 }).success).toBe(false);
  });

  it('requires at least one envelope and a known class', () => {
    const env = { deviceId: uuid, ephemeralPublicKey: key32, nonce: nonce24, ciphertext: 'AAAA' };
    const base = { clientId: 'client-id-1', to: '507f1f77bcf86cd799439011', class: 'text', envelopes: [env] };
    expect(sendDirectMessageSchema.safeParse(base).success).toBe(true);
    expect(sendDirectMessageSchema.safeParse({ ...base, envelopes: [] }).success).toBe(false);
    expect(sendDirectMessageSchema.safeParse({ ...base, class: 'image' }).success).toBe(false);
    expect(sendDirectMessageSchema.safeParse({ ...base, expiresInSeconds: 123 }).success).toBe(false);
  });

  it('validates device registration', () => {
    const d = {
      deviceId: uuid,
      name: 'Pixel',
      platform: 'android',
      identityKey: key32,
      signingKey: key32,
      identityKeySignature: sig64,
    };
    expect(registerDeviceSchema.safeParse(d).success).toBe(true);
    expect(registerDeviceSchema.safeParse({ ...d, platform: 'web' }).success).toBe(false);
  });
});
