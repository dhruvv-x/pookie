import sodium from 'react-native-libsodium';
import { withCompat } from './cryptoCompat';
import type { SodiumApi } from './deviceCrypto';

/**
 * Real libsodium (native JSI module from react-native-libsodium; needs the dev build).
 * The native module has no crypto_scalarmult, crypto_auth_hmacsha256 or crypto_hash, so `withCompat` supplies bit-identical
 * pure-JS versions of those three (see cryptoCompat.ts). Everything else is the native function.
 */
export async function getSodium(): Promise<SodiumApi> {
  await sodium.ready;
  return withCompat(sodium as unknown as object) as unknown as SodiumApi;
}
