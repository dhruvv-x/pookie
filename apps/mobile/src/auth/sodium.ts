import sodium from 'react-native-libsodium';
import type { SodiumApi } from './deviceCrypto';

/** Real libsodium (native JSI module from react-native-libsodium; needs the dev build). */
export async function getSodium(): Promise<SodiumApi> {
  await sodium.ready;
  return sodium as unknown as SodiumApi;
}
