import {
  groupAdString,
  groupMessageSignedString,
  groupSignalSchema,
  payloadSchema,
  skdSignedString,
  type Envelope,
  type GroupPayload,
  type GroupSignal,
  type PlaintextPayload,
} from '@pookie/shared';
import type { DeviceIdentity } from '../auth/deviceCrypto';
import type { TargetDevice } from '../auth/messageCrypto';
import { getSodium } from '../auth/sodium';
import { base64ToBytes, bytesToBase64 } from '../lib/base64';
import {
  createReceiveChain,
  createSendChain,
  ratchetReceive,
  ratchetSend,
  type Hmac,
  type ReceiveChain,
  type SendChain,
} from './senderKeyChain';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
export interface GroupSodium {
  ready: Promise<void>;
  randombytes_buf(len: number): Uint8Array;
  crypto_auth_hmacsha256(message: Uint8Array, key: Uint8Array): Uint8Array;
  crypto_sign_detached(message: Uint8Array, privateKey: Uint8Array): Uint8Array;
  crypto_sign_verify_detached(sig: Uint8Array, msg: Uint8Array, pk: Uint8Array): boolean;
  crypto_box_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_scalarmult(sk: Uint8Array, pk: Uint8Array): Uint8Array;
  crypto_aead_xchacha20poly1305_ietf_encrypt(msg: Uint8Array, ad: Uint8Array, nsec: null, nonce: Uint8Array, key: Uint8Array): Uint8Array;
  crypto_aead_xchacha20poly1305_ietf_decrypt(nsec: null, ciphertext: Uint8Array, ad: Uint8Array, nonce: Uint8Array, key: Uint8Array): Uint8Array;
}
export function makeSodiumHmac(sodium: Pick<GroupSodium, 'crypto_auth_hmacsha256'>): Hmac {
  return (key: Uint8Array, data: Uint8Array) => sodium.crypto_auth_hmacsha256(data, key);
}
export function generateSenderSendChain(sodium: Pick<GroupSodium, 'randombytes_buf'>, epoch: number): SendChain {
  return createSendChain(epoch, sodium.randombytes_buf(32));
}
export function signSkdPayload(sodium: Pick<GroupSodium, 'crypto_sign_detached'>, identity: DeviceIdentity, params: { groupId: string; epoch: number; chainIndex: number; chainKey: string }): string {
  const canonical = skdSignedString({ groupId: params.groupId, epoch: params.epoch, chainIndex: params.chainIndex, senderDeviceId: identity.deviceId, chainKey: params.chainKey });
  return bytesToBase64(sodium.crypto_sign_detached(encoder.encode(canonical), base64ToBytes(identity.signingSecretKey)));
}
export function verifySkdPayload(sodium: Pick<GroupSodium, 'crypto_sign_verify_detached'>, senderSigningKeyB64: string, senderDeviceId: string, skd: { groupId: string; epoch: number; chainIndex: number; chainKey: string; signature: string }): boolean {
  const canonical = skdSignedString({ groupId: skd.groupId, epoch: skd.epoch, chainIndex: skd.chainIndex, senderDeviceId, chainKey: skd.chainKey });
  return sodium.crypto_sign_verify_detached(base64ToBytes(skd.signature), encoder.encode(canonical), base64ToBytes(senderSigningKeyB64));
}
export function encryptGroupPayloadWithSodium(sodium: Pick<GroupSodium, 'crypto_auth_hmacsha256' | 'randombytes_buf' | 'crypto_aead_xchacha20poly1305_ietf_encrypt' | 'crypto_sign_detached'>, params: { identity: DeviceIdentity; groupId: string; clientId: string; chain: SendChain; payload: PlaintextPayload }): { nextChain: SendChain; wirePayload: GroupPayload } {
  const { chain: nextChain, index, messageKey } = ratchetSend(params.chain, makeSodiumHmac(sodium));
  const nonceBytes = sodium.randombytes_buf(24);
  const nonce = bytesToBase64(nonceBytes);
  const ad = encoder.encode(groupAdString({ groupId: params.groupId, epoch: params.chain.epoch, index, senderDeviceId: params.identity.deviceId, clientId: params.clientId }));
  const ciphertext = bytesToBase64(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(encoder.encode(JSON.stringify(params.payload)), ad, null, nonceBytes, messageKey));
  const signedStr = groupMessageSignedString({ groupId: params.groupId, epoch: params.chain.epoch, index, senderDeviceId: params.identity.deviceId, nonce, ciphertext });
  const signature = bytesToBase64(sodium.crypto_sign_detached(encoder.encode(signedStr), base64ToBytes(params.identity.signingSecretKey)));
  return { nextChain, wirePayload: { senderKeyEpoch: params.chain.epoch, chainIndex: index, nonce, ciphertext, signature } };
}
export function decryptGroupPayloadWithSodium(sodium: Pick<GroupSodium, 'crypto_auth_hmacsha256' | 'crypto_sign_verify_detached' | 'crypto_aead_xchacha20poly1305_ietf_decrypt'>, params: { groupId: string; clientId: string; senderDeviceId: string; senderSigningKey: string; chain: ReceiveChain; wirePayload: GroupPayload }): { nextChain: ReceiveChain; payload: PlaintextPayload } {
  if (params.wirePayload.senderKeyEpoch !== params.chain.epoch) throw new Error('epoch_mismatch');
  const signedStr = groupMessageSignedString({ groupId: params.groupId, epoch: params.wirePayload.senderKeyEpoch, index: params.wirePayload.chainIndex, senderDeviceId: params.senderDeviceId, nonce: params.wirePayload.nonce, ciphertext: params.wirePayload.ciphertext });
  if (!sodium.crypto_sign_verify_detached(base64ToBytes(params.wirePayload.signature), encoder.encode(signedStr), base64ToBytes(params.senderSigningKey))) throw new Error('bad_signature');
  const { chain: nextChain, messageKey } = ratchetReceive(params.chain, params.wirePayload.chainIndex, makeSodiumHmac(sodium));
  const ad = encoder.encode(groupAdString({ groupId: params.groupId, epoch: params.wirePayload.senderKeyEpoch, index: params.wirePayload.chainIndex, senderDeviceId: params.senderDeviceId, clientId: params.clientId }));
  const plainBytes = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, base64ToBytes(params.wirePayload.ciphertext), ad, base64ToBytes(params.wirePayload.nonce), messageKey);
  const res = payloadSchema.safeParse(JSON.parse(decoder.decode(plainBytes)));
  if (!res.success) throw new Error('invalid_group_payload');
  return { nextChain, payload: res.data };
}
function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) { out.set(a, offset); offset += a.length; }
  return out;
}
function hkdfSha256Sync(sodium: Pick<GroupSodium, 'crypto_auth_hmacsha256'>, ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Uint8Array {
  const prk = sodium.crypto_auth_hmacsha256(ikm, salt);
  return sodium.crypto_auth_hmacsha256(concatBytes(info, new Uint8Array([0x01])), prk).slice(0, 32);
}
export async function encryptGroupSignalEnvelopes(params: { senderIdentity: DeviceIdentity; recipients: TargetDevice[]; clientId: string; signal: GroupSignal }): Promise<Envelope[]> {
  const sodium = (await getSodium()) as unknown as GroupSodium;
  await sodium.ready;
  const plaintextBytes = encoder.encode(JSON.stringify(params.signal));
  const infoBytes = encoder.encode('pookie-v1-msg');
  const envelopes: Envelope[] = [];
  for (const target of params.recipients) {
    if (target.deviceId === params.senderIdentity.deviceId) continue;
    const targetIdentityPk = base64ToBytes(target.identityKey);
    if (!sodium.crypto_sign_verify_detached(base64ToBytes(target.identityKeySignature), targetIdentityPk, base64ToBytes(target.signingKey))) {
      throw new Error('Invalid device key signature for device ' + target.deviceId);
    }
    const eph = sodium.crypto_box_keypair();
    const shared = sodium.crypto_scalarmult(eph.privateKey, targetIdentityPk);
    const key = hkdfSha256Sync(sodium, shared, concatBytes(eph.publicKey, targetIdentityPk), infoBytes);
    const nonce = sodium.randombytes_buf(24);
    const ad = encoder.encode(params.senderIdentity.deviceId + target.deviceId + params.clientId);
    const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintextBytes, ad, null, nonce, key);
    envelopes.push({ deviceId: target.deviceId, ephemeralPublicKey: bytesToBase64(eph.publicKey), nonce: bytesToBase64(nonce), ciphertext: bytesToBase64(ciphertext) });
  }
  return envelopes;
}
export async function decryptAnyDirectEnvelope(params: { myIdentity: DeviceIdentity; senderDeviceId: string; clientId: string; envelope: Envelope }): Promise<{ kind: 'payload'; data: PlaintextPayload } | { kind: 'signal'; data: GroupSignal }> {
  const sodium = (await getSodium()) as unknown as GroupSodium;
  await sodium.ready;
  const shared = sodium.crypto_scalarmult(base64ToBytes(params.myIdentity.identitySecretKey), base64ToBytes(params.envelope.ephemeralPublicKey));
  const key = hkdfSha256Sync(sodium, shared, concatBytes(base64ToBytes(params.envelope.ephemeralPublicKey), base64ToBytes(params.myIdentity.identityPublicKey)), encoder.encode('pookie-v1-msg'));
  const ad = encoder.encode(params.senderDeviceId + params.myIdentity.deviceId + params.clientId);
  const plainBytes = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, base64ToBytes(params.envelope.ciphertext), ad, base64ToBytes(params.envelope.nonce), key);
  const parsed: unknown = JSON.parse(decoder.decode(plainBytes));
  const sigRes = groupSignalSchema.safeParse(parsed);
  if (sigRes.success) return { kind: 'signal', data: sigRes.data };
  const payRes = payloadSchema.safeParse(parsed);
  if (payRes.success) return { kind: 'payload', data: payRes.data };
  throw new Error('unsupported_payload');
}
export { createReceiveChain, createSendChain };
export type { ReceiveChain, SendChain };
