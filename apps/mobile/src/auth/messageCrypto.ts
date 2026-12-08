import { payloadSchema, prekeyEnvelopeAd, spkSignedBytes, type Envelope, type PlaintextPayload, type SignedPrekey } from '@pookie/shared';
import { base64ToBytes, bytesToBase64 } from '../lib/base64';
import type { DeviceIdentity } from './deviceCrypto';
import { getSodium } from './sodium';

export interface TargetDevice {
  deviceId: string;
  identityKey: string;
  signingKey: string;
  identityKeySignature: string;
  /** current rotating signed prekey (docs/PROTOCOL.md section 26); absent = encrypt to the identity key (v1) */
  signedPrekey?: SignedPrekey | undefined;
}

/** Private key of one of my signed prekeys by id (current, pending or retired), or null when it is gone. */
export type PrekeyLookup = (id: number) => Promise<{ publicKey: string; secretKey: string } | null>;

/** A v2 envelope names a prekey this phone no longer has (deleted, or never had). Shown as "cannot decrypt". */
export class PrekeyUnavailableError extends Error {
  constructor() {
    super('prekey_unavailable');
    this.name = 'PrekeyUnavailableError';
  }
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

/**
 * One envelope per target device (docs/PROTOCOL.md sections 3 and 26.3). A target that lists a signed prekey gets a v2
 * envelope (encrypted to the prekey, `prekeyId` set) unless `useV2` is false (scheduled messages stay v1, section 26.6).
 */
export async function encryptBytesForTargets(params: {
  senderDeviceId: string;
  recipients: TargetDevice[];
  clientId: string;
  plaintext: Uint8Array;
  useV2?: boolean;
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

  const envelopes: Envelope[] = [];

  for (const target of params.recipients) {
    if (target.deviceId === params.senderDeviceId) continue;

    const targetIdentityPk = base64ToBytes(target.identityKey);
    const targetSigningPk = base64ToBytes(target.signingKey);
    const targetSig = base64ToBytes(target.identityKeySignature);

    const valid = sodium.crypto_sign_verify_detached(targetSig, targetIdentityPk, targetSigningPk);
    if (!valid) {
      throw new Error(`Invalid device key signature for device ${target.deviceId}`);
    }

    let targetPk = targetIdentityPk;
    let info = 'pookie-v1-msg';
    let ad = `${params.senderDeviceId}${target.deviceId}${params.clientId}`;
    let prekeyId: number | undefined;
    const spk = params.useV2 === false ? undefined : target.signedPrekey;
    if (spk) {
      const spkPk = base64ToBytes(spk.publicKey);
      if (!sodium.crypto_sign_verify_detached(base64ToBytes(spk.signature), spkSignedBytes(spk.id, spkPk), targetSigningPk)) {
        throw new Error(`Invalid prekey signature for device ${target.deviceId}`);
      }
      targetPk = spkPk;
      info = 'pookie-v2-msg';
      ad = prekeyEnvelopeAd(params.senderDeviceId, target.deviceId, params.clientId, spk.id);
      prekeyId = spk.id;
    }

    const eph = sodium.crypto_box_keypair();
    const shared = sodium.crypto_scalarmult(eph.privateKey, targetPk);
    const key = await hkdfSha256(shared, concatBytes(eph.publicKey, targetPk), encoder.encode(info));
    const nonce = sodium.randombytes_buf(24);
    const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(params.plaintext, encoder.encode(ad), null, nonce, key);

    envelopes.push({
      deviceId: target.deviceId,
      ...(prekeyId !== undefined ? { prekeyId } : {}),
      ephemeralPublicKey: bytesToBase64(eph.publicKey),
      nonce: bytesToBase64(nonce),
      ciphertext: bytesToBase64(ciphertext),
    });
  }

  return envelopes;
}

export async function encryptEnvelopes(params: {
  senderIdentity: DeviceIdentity;
  recipients: TargetDevice[];
  clientId: string;
  payload: PlaintextPayload;
  useV2?: boolean;
}): Promise<Envelope[]> {
  return encryptBytesForTargets({
    senderDeviceId: params.senderIdentity.deviceId,
    recipients: params.recipients,
    clientId: params.clientId,
    plaintext: encoder.encode(JSON.stringify(params.payload)),
    ...(params.useV2 === false ? { useV2: false } : {}),
  });
}

/** Opens one envelope (v1 with the identity key, v2 with the prekey named by `prekeyId`) and returns the plaintext bytes. */
export async function decryptEnvelopeBytes(params: {
  myIdentity: DeviceIdentity;
  senderDeviceId: string;
  clientId: string;
  envelope: Envelope;
  prekeyLookup?: PrekeyLookup | undefined;
}): Promise<Uint8Array> {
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

  let mySk = base64ToBytes(params.myIdentity.identitySecretKey);
  let myPk = base64ToBytes(params.myIdentity.identityPublicKey);
  let info = 'pookie-v1-msg';
  let ad = `${params.senderDeviceId}${params.myIdentity.deviceId}${params.clientId}`;
  const prekeyId = params.envelope.prekeyId;
  if (prekeyId !== undefined) {
    const rec = params.prekeyLookup ? await params.prekeyLookup(prekeyId) : null;
    if (!rec) throw new PrekeyUnavailableError();
    mySk = base64ToBytes(rec.secretKey);
    myPk = base64ToBytes(rec.publicKey);
    info = 'pookie-v2-msg';
    ad = prekeyEnvelopeAd(params.senderDeviceId, params.myIdentity.deviceId, params.clientId, prekeyId);
  }
  const ephPk = base64ToBytes(params.envelope.ephemeralPublicKey);
  const nonce = base64ToBytes(params.envelope.nonce);
  const ciphertext = base64ToBytes(params.envelope.ciphertext);

  const shared = sodium.crypto_scalarmult(mySk, ephPk);
  const key = await hkdfSha256(shared, concatBytes(ephPk, myPk), encoder.encode(info));
  return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, encoder.encode(ad), nonce, key);
}

export async function decryptEnvelope(params: {
  myIdentity: DeviceIdentity;
  senderDeviceId: string;
  clientId: string;
  envelope: Envelope;
  prekeyLookup?: PrekeyLookup | undefined;
}): Promise<PlaintextPayload> {
  const plainBytes = await decryptEnvelopeBytes(params);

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
