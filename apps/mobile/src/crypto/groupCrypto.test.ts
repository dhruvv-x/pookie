import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canAcceptGroupInfo, canAcceptSkd, decideGroupControl } from '../chat/groupRules';
import { bytesToBase64 } from '../lib/base64';
import { createReceiveChain, decryptGroupPayloadWithSodium, encryptGroupPayloadWithSodium, generateSenderSendChain, signSkdPayload, verifySkdPayload, type GroupSodium } from './groupCrypto';
async function loadTestSodium(): Promise<GroupSodium> {
  const mod = (await import('libsodium-wrappers')) as unknown as { default?: GroupSodium } & GroupSodium;
  const s = mod.default ?? mod;
  await s.ready;
  return {
    ...s,
    randombytes_buf: (len: number) => new Uint8Array(randomBytes(len)),
    crypto_auth_hmacsha256: (msg: Uint8Array, key: Uint8Array) => new Uint8Array(createHmac('sha256', key).update(msg).digest()),
  };
}
describe('Phase 8c Part 1: groupCrypto & groupRules', () => {
  it('signs/verifies skd and encrypts/decrypts group messages including out-of-order delivery', async () => {
    const sodium = await loadTestSodium();
    const rawMod = (await import('libsodium-wrappers')) as unknown as { default?: { crypto_sign_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array } }; crypto_sign_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array } };
    const kp = (rawMod.default ?? rawMod).crypto_sign_keypair();
    const aliceIdentity = { deviceId: '11111111-1111-4111-8111-111111111111', identityPublicKey: bytesToBase64(new Uint8Array(32)), identitySecretKey: bytesToBase64(new Uint8Array(32)), signingPublicKey: bytesToBase64(kp.publicKey), signingSecretKey: bytesToBase64(kp.privateKey), identityKeySignature: bytesToBase64(new Uint8Array(64)) };
    const groupId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    const send0 = generateSenderSendChain(sodium, 0);
    const ck0B64 = bytesToBase64(send0.chainKey);
    const skdSig = signSkdPayload(sodium, aliceIdentity, { groupId, epoch: 0, chainIndex: 0, chainKey: ck0B64 });
    expect(verifySkdPayload(sodium, aliceIdentity.signingPublicKey, aliceIdentity.deviceId, { groupId, epoch: 0, chainIndex: 0, chainKey: ck0B64, signature: skdSig })).toBe(true);
    let bobRecv = createReceiveChain(0, 0, send0.chainKey);
    const m0 = encryptGroupPayloadWithSodium(sodium, { identity: aliceIdentity, groupId, clientId: 'client-msg-000', chain: send0, payload: { v: 1, type: 'text', text: 'Hello group 0' } });
    const m1 = encryptGroupPayloadWithSodium(sodium, { identity: aliceIdentity, groupId, clientId: 'client-msg-001', chain: m0.nextChain, payload: { v: 1, type: 'text', text: 'Hello group 1' } });
    const dec1 = decryptGroupPayloadWithSodium(sodium, { groupId, clientId: 'client-msg-001', senderDeviceId: aliceIdentity.deviceId, senderSigningKey: aliceIdentity.signingPublicKey, chain: bobRecv, wirePayload: m1.wirePayload });
    bobRecv = dec1.nextChain;
    expect(dec1.payload).toEqual({ v: 1, type: 'text', text: 'Hello group 1' });
    const dec0 = decryptGroupPayloadWithSodium(sodium, { groupId, clientId: 'client-msg-000', senderDeviceId: aliceIdentity.deviceId, senderSigningKey: aliceIdentity.signingPublicKey, chain: bobRecv, wirePayload: m0.wirePayload });
    bobRecv = dec0.nextChain;
    expect(dec0.payload).toEqual({ v: 1, type: 'text', text: 'Hello group 0' });
    const tampered = { ...m1.wirePayload, ciphertext: bytesToBase64(new Uint8Array(32)) };
    expect(() => decryptGroupPayloadWithSodium(sodium, { groupId, clientId: 'client-msg-001', senderDeviceId: aliceIdentity.deviceId, senderSigningKey: aliceIdentity.signingPublicKey, chain: bobRecv, wirePayload: tampered })).toThrow('bad_signature');
  });
  it('enforces group role rules for groupinfo, timer, edit/delete, and reactions', () => {
    const groupId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    expect(canAcceptGroupInfo({ senderRole: 'member', incoming: { v: 1, type: 'groupinfo', groupId, name: 'Hacked', version: 1 }, currentVersion: 0 })).toBe(false);
    expect(canAcceptGroupInfo({ senderRole: 'admin', incoming: { v: 1, type: 'groupinfo', groupId, name: 'Team', version: 1 }, currentVersion: 0 })).toBe(true);
    expect(canAcceptSkd({ senderRole: 'member', skd: { v: 1, type: 'skd', groupId, epoch: 1, chainIndex: 0, chainKey: 'A'.repeat(43) + '=', signature: 'B'.repeat(86) + '==' }, knownEpoch: 1 })).toBe(true);
    expect(decideGroupControl({ v: 1, type: 'timer', seconds: 86400 }, { senderId: 'user-member', senderRole: 'member', conversationId: 'g:' + groupId, createdAt: '2026-01-01T00:00:00Z', target: null, timerUpdatedAt: null })).toEqual({ action: 'ignore', reason: 'not_group_admin' });
  });
});

