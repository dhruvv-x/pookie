/**
 * Verifies the Ed25519 signature that binds a device's X25519 identity key to its Ed25519 signing key
 * (docs/PROTOCOL.md section 2). Done on the server so that nobody can publish a key list that the
 * owner's own signing key did not vouch for.
 */
import { spkSignedBytes, type SignedPrekey } from '@pookie/shared';

interface SodiumLike {
  ready: Promise<void>;
  crypto_sign_verify_detached(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
}

let sodiumPromise: Promise<SodiumLike> | undefined;

function loadSodium(): Promise<SodiumLike> {
  if (!sodiumPromise) {
    sodiumPromise = (async () => {
      const mod = (await import('libsodium-wrappers')) as unknown as { default?: SodiumLike } & SodiumLike;
      // libsodium-wrappers fills in its functions after `ready`, so use the live module object.
      const sodium = mod.default ?? mod;
      await sodium.ready;
      return sodium;
    })();
  }
  return sodiumPromise;
}

export interface DeviceKeyMaterial {
  identityKey: string;
  signingKey: string;
  identityKeySignature: string;
}

export async function verifyDeviceKeySignature(keys: DeviceKeyMaterial): Promise<boolean> {
  try {
    const sodium = await loadSodium();
    const identity = new Uint8Array(Buffer.from(keys.identityKey, 'base64'));
    const signingKey = new Uint8Array(Buffer.from(keys.signingKey, 'base64'));
    const signature = new Uint8Array(Buffer.from(keys.identityKeySignature, 'base64'));
    if (identity.length !== 32 || signingKey.length !== 32 || signature.length !== 64) return false;
    return sodium.crypto_sign_verify_detached(signature, identity, signingKey);
  } catch {
    return false;
  }
}

/**
 * Verifies that a signed prekey was made by the device owner: Ed25519 signature by the device signing key over
 * `spkSignedBytes(id, publicKey)` (docs/PROTOCOL.md section 26.1).
 */
export async function verifyPrekeySignature(signingKeyB64: string, prekey: SignedPrekey): Promise<boolean> {
  try {
    const sodium = await loadSodium();
    const signingKey = new Uint8Array(Buffer.from(signingKeyB64, 'base64'));
    const publicKey = new Uint8Array(Buffer.from(prekey.publicKey, 'base64'));
    const signature = new Uint8Array(Buffer.from(prekey.signature, 'base64'));
    if (signingKey.length !== 32 || publicKey.length !== 32 || signature.length !== 64) return false;
    return sodium.crypto_sign_verify_detached(signature, spkSignedBytes(prekey.id, publicKey), signingKey);
  } catch {
    return false;
  }
}
