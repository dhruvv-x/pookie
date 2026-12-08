import type { Platform, RegisterDevice, SignedPrekey } from '@pookie/shared';
import { base64ToBytes, bytesToBase64 } from '../lib/base64';

/** The few libsodium functions we use. Both react-native-libsodium and libsodium-wrappers provide them. */
export interface SodiumApi {
  ready: Promise<void>;
  crypto_box_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_sign_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_sign_detached(message: Uint8Array, privateKey: Uint8Array): Uint8Array;
  randombytes_buf(length: number): Uint8Array;
}

/** Everything is standard base64. The two *SecretKey fields NEVER leave the phone (SecureStore only). */
export interface DeviceIdentity {
  deviceId: string;
  identityPublicKey: string;
  identitySecretKey: string;
  signingPublicKey: string;
  signingSecretKey: string;
  identityKeySignature: string;
}

/** RFC 4122 version 4 uuid from 16 random bytes. */
export function uuidV4FromBytes(bytes: Uint8Array): string {
  if (bytes.length !== 16) throw new Error('need 16 bytes');
  const b = Uint8Array.from(bytes);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * X25519 identity key + Ed25519 signing key. The Ed25519 key signs the RAW identity public key bytes
 * (docs/PROTOCOL.md section 2; the server verifies exactly this).
 */
export async function generateDeviceIdentity(sodium: SodiumApi): Promise<DeviceIdentity> {
  await sodium.ready;
  const identity = sodium.crypto_box_keypair();
  const signing = sodium.crypto_sign_keypair();
  const signature = sodium.crypto_sign_detached(identity.publicKey, signing.privateKey);
  return {
    deviceId: uuidV4FromBytes(sodium.randombytes_buf(16)),
    identityPublicKey: bytesToBase64(identity.publicKey),
    identitySecretKey: bytesToBase64(identity.privateKey),
    signingPublicKey: bytesToBase64(signing.publicKey),
    signingSecretKey: bytesToBase64(signing.privateKey),
    identityKeySignature: bytesToBase64(signature),
  };
}

/** Public part only: this is what gets uploaded in the login/register request. */
export function toRegisterDevice(
  identity: DeviceIdentity,
  info: { name: string; platform: Platform },
  signedPrekey?: SignedPrekey,
): RegisterDevice {
  return {
    deviceId: identity.deviceId,
    name: info.name.slice(0, 60) || 'Unknown device',
    platform: info.platform,
    identityKey: identity.identityPublicKey,
    signingKey: identity.signingPublicKey,
    identityKeySignature: identity.identityKeySignature,
    ...(signedPrekey ? { signedPrekey } : {}),
  };
}

const B64_BYTES = { identityPublic: 32, identitySecret: 32, signingPublic: 32, signingSecret: 64, signature: 64 };

/** Defensive parse of what we read back from SecureStore. Returns null when anything looks wrong. */
export function parseDeviceIdentity(raw: string | null): DeviceIdentity | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<DeviceIdentity> | null;
    if (!v) return null;
    const lens: Array<[string | undefined, number]> = [
      [v.identityPublicKey, B64_BYTES.identityPublic],
      [v.identitySecretKey, B64_BYTES.identitySecret],
      [v.signingPublicKey, B64_BYTES.signingPublic],
      [v.signingSecretKey, B64_BYTES.signingSecret],
      [v.identityKeySignature, B64_BYTES.signature],
    ];
    for (const [value, bytes] of lens) {
      if (typeof value !== 'string' || base64ToBytes(value).length !== bytes) return null;
    }
    if (typeof v.deviceId !== 'string' || v.deviceId.length !== 36) return null;
    return v as DeviceIdentity;
  } catch {
    return null;
  }
}
