import { createHmac, randomBytes } from 'node:crypto';
import { spkSignedBytes } from '@pookie/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { bytesToBase64 } from '../lib/base64';
import type { DeviceIdentity } from './deviceCrypto';

type S = {
  ready: Promise<void>;
  crypto_box_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_sign_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_sign_detached(m: Uint8Array, sk: Uint8Array): Uint8Array;
};
let sodium: S;

vi.mock('./sodium', async () => {
  const mod = (await import('libsodium-wrappers')) as unknown as { default?: S } & S;
  const s = mod.default ?? mod;
  await s.ready;
  const api = {
    ...s,
    randombytes_buf: (len: number) => new Uint8Array(randomBytes(len)),
    crypto_auth_hmacsha256: (msg: Uint8Array, key: Uint8Array) => new Uint8Array(createHmac('sha256', key).update(msg).digest()),
  };
  return { getSodium: async () => api };
});

const { encryptEnvelopes, decryptEnvelope, PrekeyUnavailableError } = await import('./messageCrypto');
const { encryptGroupSignalEnvelopes, decryptAnyDirectEnvelope } = await import('../crypto/groupCrypto');

beforeAll(async () => {
  const mod = (await import('libsodium-wrappers')) as unknown as { default?: S } & S;
  sodium = mod.default ?? mod;
  await sodium.ready;
});

function makeDevice(deviceId: string) {
  const idk = sodium.crypto_box_keypair();
  const sig = sodium.crypto_sign_keypair();
  const identity: DeviceIdentity = {
    deviceId,
    identityPublicKey: bytesToBase64(idk.publicKey),
    identitySecretKey: bytesToBase64(idk.privateKey),
    signingPublicKey: bytesToBase64(sig.publicKey),
    signingSecretKey: bytesToBase64(sig.privateKey),
    identityKeySignature: bytesToBase64(sodium.crypto_sign_detached(idk.publicKey, sig.privateKey)),
  };
  const spk = sodium.crypto_box_keypair();
  const id = 7;
  const signedPrekey = {
    id,
    publicKey: bytesToBase64(spk.publicKey),
    signature: bytesToBase64(sodium.crypto_sign_detached(spkSignedBytes(id, spk.publicKey), sig.privateKey)),
  };
  const target = {
    deviceId,
    identityKey: identity.identityPublicKey,
    signingKey: identity.signingPublicKey,
    identityKeySignature: identity.identityKeySignature,
  };
  const lookup = async (want: number) => (want === id ? { publicKey: signedPrekey.publicKey, secretKey: bytesToBase64(spk.privateKey) } : null);
  return { identity, signedPrekey, target, lookup };
}

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const payload = { v: 1 as const, type: 'text' as const, text: 'hello v2' };

describe('v2 envelopes (PROTOCOL 26.3)', () => {
  it('round trip: with a prekey the envelope is v2, opens with the prekey and not with the identity key', async () => {
    const a = makeDevice(A);
    const b = makeDevice(B);
    const [env] = await encryptEnvelopes({ senderIdentity: a.identity, recipients: [{ ...b.target, signedPrekey: b.signedPrekey }], clientId: 'client-000001', payload });
    expect(env?.prekeyId).toBe(7);
    const out = await decryptEnvelope({ myIdentity: b.identity, senderDeviceId: A, clientId: 'client-000001', envelope: env!, prekeyLookup: b.lookup });
    expect(out).toEqual(payload);
    // the identity key alone can no longer open it: same envelope, prekeyId removed -> v1 path -> authentication fails
    const { prekeyId: _drop, ...asV1 } = env!;
    void _drop;
    await expect(decryptEnvelope({ myIdentity: b.identity, senderDeviceId: A, clientId: 'client-000001', envelope: asV1 })).rejects.toThrow();
  });

  it('without a listed prekey, or with useV2 false, the envelope is v1 and opens without any prekey', async () => {
    const a = makeDevice(A);
    const b = makeDevice(B);
    for (const [targets, useV2] of [[[b.target], true], [[{ ...b.target, signedPrekey: b.signedPrekey }], false]] as const) {
      const [env] = await encryptEnvelopes({ senderIdentity: a.identity, recipients: [...targets], clientId: 'client-000002', payload, useV2 });
      expect(env?.prekeyId).toBeUndefined();
      expect(await decryptEnvelope({ myIdentity: b.identity, senderDeviceId: A, clientId: 'client-000002', envelope: env! })).toEqual(payload);
    }
  });

  it('a deleted / unknown prekey id is "unavailable" (cannot decrypt), a wrong clientId fails', async () => {
    const a = makeDevice(A);
    const b = makeDevice(B);
    const [env] = await encryptEnvelopes({ senderIdentity: a.identity, recipients: [{ ...b.target, signedPrekey: b.signedPrekey }], clientId: 'client-000003', payload });
    await expect(decryptEnvelope({ myIdentity: b.identity, senderDeviceId: A, clientId: 'client-000003', envelope: env!, prekeyLookup: async () => null })).rejects.toBeInstanceOf(PrekeyUnavailableError);
    await expect(decryptEnvelope({ myIdentity: b.identity, senderDeviceId: A, clientId: 'client-other-1', envelope: env!, prekeyLookup: b.lookup })).rejects.toThrow();
  });

  it('refuses a prekey whose signature does not come from the device signing key', async () => {
    const a = makeDevice(A);
    const b = makeDevice(B);
    const evil = makeDevice(B);
    await expect(
      encryptEnvelopes({ senderIdentity: a.identity, recipients: [{ ...b.target, signedPrekey: evil.signedPrekey }], clientId: 'client-000004', payload }),
    ).rejects.toThrow(/prekey signature/);
  });

  it('sender-key distribution (group signal) gets v2 too and decrypts through decryptAnyDirectEnvelope', async () => {
    const a = makeDevice(A);
    const b = makeDevice(B);
    const signal = { v: 1 as const, type: 'skd' as const, groupId: 'aaaaaaaaaaaaaaaaaaaaaaaa', epoch: 0, chainIndex: 0, chainKey: bytesToBase64(new Uint8Array(32)), signature: bytesToBase64(new Uint8Array(64)) };
    const [env] = await encryptGroupSignalEnvelopes({ senderIdentity: a.identity, recipients: [{ ...b.target, signedPrekey: b.signedPrekey }], clientId: 'client-000005', signal });
    expect(env?.prekeyId).toBe(7);
    const res = await decryptAnyDirectEnvelope({ myIdentity: b.identity, senderDeviceId: A, clientId: 'client-000005', envelope: env!, prekeyLookup: b.lookup });
    expect(res.kind).toBe('signal');
  });
});
