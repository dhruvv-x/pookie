import { File, Paths } from 'expo-file-system';
import type { SessionManager } from '../auth/session';
import { getSodium } from '../auth/sodium';
import { base64ToBytes, bytesToBase64 } from '../lib/base64';
import { config } from '../lib/config';
import { mediaUploadQuery, type MediaTarget } from './mediaTarget';

export interface EncryptedMediaDescriptor {
  mediaId: string;
  mediaKind: 'image' | 'video' | 'audio' | 'file';
  fileKey: string;
  nonce: string;
  mime: string;
  name: string;
  size: number;
  durationMs?: number;
}

export async function encryptAndUploadMedia(params: {
  session: SessionManager;
  /** one peer (1:1 chat) or a group (PROTOCOL.md section 8) */
  target: MediaTarget;
  /** the chat's disappearing timer: the server removes the blob when the message expires */
  expiresInSeconds?: number | undefined;
  localUri: string;
  mediaKind: 'image' | 'video' | 'audio' | 'file';
  mime: string;
  name: string;
  durationMs?: number;
}): Promise<EncryptedMediaDescriptor> {
  const sodium = (await getSodium()) as unknown as {
    ready: Promise<void>;
    randombytes_buf(len: number): Uint8Array;
    crypto_aead_xchacha20poly1305_ietf_encrypt(
      msg: Uint8Array,
      ad: null,
      nsec: null,
      nonce: Uint8Array,
      key: Uint8Array,
    ): Uint8Array;
  };
  await sodium.ready;

  const srcFile = new File(params.localUri);
  const plainBytes = await srcFile.bytes();
  const fileKey = sodium.randombytes_buf(32);
  const nonce = sodium.randombytes_buf(24);
  const cipherBytes = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plainBytes, null, null, nonce, fileKey);

  const token = await params.session.getFreshAccessToken();
  const res = await fetch(`${config.apiUrl}/api/media/upload?${mediaUploadQuery(params.target, params.expiresInSeconds)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
    },
    body: cipherBytes as unknown as BodyInit,
  });

  if (!res.ok) {
    throw new Error(`Media upload failed (${res.status})`);
  }

  const data = (await res.json()) as { mediaId: string; sizeBytes: number };
  return {
    mediaId: data.mediaId,
    mediaKind: params.mediaKind,
    fileKey: bytesToBase64(fileKey),
    nonce: bytesToBase64(nonce),
    mime: params.mime,
    name: params.name,
    size: plainBytes.length,
    durationMs: params.durationMs,
  };
}

export async function downloadAndDecryptMedia(params: {
  session: SessionManager;
  descriptor: EncryptedMediaDescriptor;
}): Promise<string> {
  const ext = params.descriptor.name.split('.').pop() || 'bin';
  const cachedFile = new File(Paths.cache, `pookie_${params.descriptor.mediaId}.${ext}`);
  if (cachedFile.exists) {
    return cachedFile.uri;
  }

  const token = await params.session.getFreshAccessToken();
  const res = await fetch(`${config.apiUrl}/api/media/${encodeURIComponent(params.descriptor.mediaId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Media download failed (${res.status})`);
  }

  const cipherBuffer = await res.arrayBuffer();
  const cipherBytes = new Uint8Array(cipherBuffer);

  const sodium = (await getSodium()) as unknown as {
    ready: Promise<void>;
    crypto_aead_xchacha20poly1305_ietf_decrypt(
      nsec: null,
      ciphertext: Uint8Array,
      ad: null,
      nonce: Uint8Array,
      key: Uint8Array,
    ): Uint8Array;
  };
  await sodium.ready;

  const plainBytes = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null,
    cipherBytes,
    null,
    base64ToBytes(params.descriptor.nonce),
    base64ToBytes(params.descriptor.fileKey),
  );

  cachedFile.write(plainBytes);
  return cachedFile.uri;
}

/** Removes the decrypted copy of a media message from the cache (delete / expiry). The ciphertext on the server is untouched. */
export function deleteCachedMedia(descriptor: Pick<EncryptedMediaDescriptor, 'mediaId' | 'name'>): void {
  try {
    const ext = descriptor.name.split('.').pop() || 'bin';
    const cachedFile = new File(Paths.cache, `pookie_${descriptor.mediaId}.${ext}`);
    if (cachedFile.exists) cachedFile.delete();
  } catch {
    // best effort: a missing or locked cache file must never break deleting the message
  }
}
