import { payloadSchema, type Envelope, type PlaintextPayload } from '@pookie/shared';
import { base64ToBytes, bytesToBase64 } from '../lib/base64';
import type { DeviceIdentity } from './deviceCrypto';
import { getSodium } from './sodium';

export interface TargetDevice {
  deviceId: string;
  identityKey: string;
  signingKey: string;
  identityKeySignature: string;
}

export type { PlaintextPayload };

/** The ciphertext authenticated fine but the plaintext is not a payload this app version understands. */
export class UnsupportedPayloadError extends Error {
  constructor() {
    super('unsupported_payload');
    this.name = 'UnsupportedPayloadError';
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

async function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Promise<Uint8Array> {
  const sodium = (await getSodium()) as unknown as {
    crypto_auth_hmacsha256(message: Uint8Array, key: Uint8Array): Uint8Array;
  };
  const prk = sodium.crypto_auth_hmacsha256(ikm, salt);
  const okm = sodium.crypto_auth_hmacsha256(concatBytes(info, new Uint8Array([0x01])), prk);
  return okm.slice(0, 32);
}

export async function encryptEnvelopes(params: {
  senderIdentity: DeviceIdentity;
  recipients: TargetDevice[];
  clientId: string;
  payload: PlaintextPayload;
}): Promise<Envelope[]> {
  const sodium = (await getSodium()) as unknown as {
    ready: Promise<void>;
    crypto_sign_verify_detached(sig: Uint8Array, msg: Uint8Array, pk: Uint8Array): boolean;
    crypto_box_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array };
    crypto_scalarmult(sk: Uint8Array, pk: Uint8Array): Uint8Array;
    randombytes_buf(len: number): Uint8Array;
    crypto_aead_xchacha20poly1305_ietf_encrypt(
      msg: Uint8Array,
      ad: Uint8Array,
      nsec: null,
      nonce: Uint8Array,
      key: Uint8Array,
    ): Uint8Array;
  };
  await sodium.ready;

  const plaintextBytes = encoder.encode(JSON.stringify(params.payload));
  const infoBytes = encoder.encode('pookie-v1-msg');
  const envelopes: Envelope[] = [];

  for (const target of params.recipients) {
    if (target.deviceId === params.senderIdentity.deviceId) continue;

    const targetIdentityPk = base64ToBytes(target.identityKey);
    const targetSigningPk = base64ToBytes(target.signingKey);
    const targetSig = base64ToBytes(target.identityKeySignature);

    const valid = sodium.crypto_sign_verify_detached(targetSig, targetIdentityPk, targetSigningPk);
    if (!valid) {
      throw new Error(`Invalid device key signature for device ${target.deviceId}`);
    }

    const eph = sodium.crypto_box_keypair();
    const shared = sodium.crypto_scalarmult(eph.privateKey, targetIdentityPk);
    const key = await hkdfSha256(shared, concatBytes(eph.publicKey, targetIdentityPk), infoBytes);
    const nonce = sodium.randombytes_buf(24);
    const ad = encoder.encode(`${params.senderIdentity.deviceId}${target.deviceId}${params.clientId}`);
    const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintextBytes, ad, null, nonce, key);

    envelopes.push({
      deviceId: target.deviceId,
      ephemeralPublicKey: bytesToBase64(eph.publicKey),
      nonce: bytesToBase64(nonce),
      ciphertext: bytesToBase64(ciphertext),
    });
  }

  return envelopes;
}

export async function decryptEnvelope(params: {
  myIdentity: DeviceIdentity;
  senderDeviceId: string;
  clientId: string;
  envelope: Envelope;
}): Promise<PlaintextPayload> {
  const sodium = (await getSodium()) as unknown as {
    ready: Promise<void>;
    crypto_scalarmult(sk: Uint8Array, pk: Uint8Array): Uint8Array;
    crypto_aead_xchacha20poly1305_ietf_decrypt(
      nsec: null,
      ciphertext: Uint8Array,
      ad: Uint8Array,
      nonce: Uint8Array,
      key: Uint8Array,
    ): Uint8Array;
  };
  await sodium.ready;

  const mySk = base64ToBytes(params.myIdentity.identitySecretKey);
  const myPk = base64ToBytes(params.myIdentity.identityPublicKey);
  const ephPk = base64ToBytes(params.envelope.ephemeralPublicKey);
  const nonce = base64ToBytes(params.envelope.nonce);
  const ciphertext = base64ToBytes(params.envelope.ciphertext);

  const shared = sodium.crypto_scalarmult(mySk, ephPk);
  const key = await hkdfSha256(shared, concatBytes(ephPk, myPk), encoder.encode('pookie-v1-msg'));
  const ad = encoder.encode(`${params.senderDeviceId}${params.myIdentity.deviceId}${params.clientId}`);
  const plainBytes = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, ad, nonce, key);

  // Untrusted input from another device: validate every field before the app acts on it.
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(plainBytes));
  } catch {
    throw new UnsupportedPayloadError();
  }
  const result = payloadSchema.safeParse(parsed);
  if (!result.success) throw new UnsupportedPayloadError();
  return result.data;
}
