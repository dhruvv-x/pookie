import { PREKEY } from './constants';

/**
 * The exact bytes a device signs (Ed25519, with its signing key) to vouch for a signed prekey
 * (docs/PROTOCOL.md section 26.1): `utf8("pookie-v1-spk") || 0x00 || uint32 big-endian(id) || publicKey`.
 */
export function spkSignedBytes(id: number, publicKey: Uint8Array): Uint8Array {
  if (!Number.isInteger(id) || id < 1 || id > PREKEY.maxId) throw new Error('invalid prekey id');
  const label = 'pookie-v1-spk';
  const out = new Uint8Array(label.length + 1 + 4 + publicKey.length);
  for (let i = 0; i < label.length; i++) out[i] = label.charCodeAt(i);
  let o = label.length;
  out[o++] = 0;
  out[o++] = (id >>> 24) & 0xff;
  out[o++] = (id >>> 16) & 0xff;
  out[o++] = (id >>> 8) & 0xff;
  out[o++] = id & 0xff;
  out.set(publicKey, o);
  return out;
}

/** Associated data of a v2 envelope (docs/PROTOCOL.md section 26.3). */
export function prekeyEnvelopeAd(senderDeviceId: string, recipientDeviceId: string, clientId: string, prekeyId: number): string {
  return `${senderDeviceId}${recipientDeviceId}${clientId}\u0000spk${prekeyId}`;
}

/**
 * Server rule (section 26.4): an envelope with `prekeyId` is accepted when the id is the device's CURRENT prekey id, or a
 * retired id that was retired less than `acceptRetiredSeconds` ago.
 */
export function isPrekeyAccepted(
  device: { signedPrekey?: { id: number } | undefined; retiredPrekeys?: ReadonlyArray<{ id: number; retiredAt: Date }> | undefined },
  prekeyId: number,
  now: Date,
): boolean {
  if (device.signedPrekey?.id === prekeyId) return true;
  const retired = device.retiredPrekeys?.find((r) => r.id === prekeyId);
  return !!retired && now.getTime() - retired.retiredAt.getTime() < PREKEY.acceptRetiredSeconds * 1000;
}
