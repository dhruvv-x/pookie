import { z } from 'zod';
import {
  DELIVERY_STATUSES,
  KEY_SIZES,
  LIMITS,
  MESSAGE_CLASSES,
  PLATFORMS,
  PREKEY,
} from './constants';

/** Length of a base64 (with padding) string encoding `bytes` raw bytes. */
const b64Len = (bytes: number) => Math.ceil(bytes / 3) * 4;

export const objectIdSchema = z.string().regex(/^[a-f0-9]{24}$/, 'invalid id');
export const uuidSchema = z.string().regex(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  'invalid uuid',
);
export const base64Schema = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/, 'invalid base64');

const fixedB64 = (bytes: number) =>
  base64Schema.refine((s) => s.length === b64Len(bytes), `expected ${bytes} bytes`);

export const x25519PublicKeySchema = fixedB64(KEY_SIZES.x25519PublicKey);
export const ed25519PublicKeySchema = fixedB64(KEY_SIZES.ed25519PublicKey);
export const ed25519SignatureSchema = fixedB64(KEY_SIZES.ed25519Signature);
export const nonceSchema = fixedB64(KEY_SIZES.xchachaNonce);

export const ciphertextSchema = base64Schema.max(LIMITS.maxCiphertextB64);

/** Rotating signed prekey of a device, public part (docs/PROTOCOL.md section 26). */
export const signedPrekeySchema = z.object({
  id: z.number().int().min(1).max(PREKEY.maxId),
  publicKey: x25519PublicKeySchema,
  /** Ed25519 signature (by the device signingKey) over `spkSignedBytes(id, publicKey)` */
  signature: ed25519SignatureSchema,
});
export type SignedPrekey = z.infer<typeof signedPrekeySchema>;

/** `PUT /api/devices/me/prekey` */
export const rotatePrekeySchema = signedPrekeySchema;

/** One copy of a message, encrypted to exactly one recipient device. */
export const envelopeSchema = z.object({
  deviceId: uuidSchema,
  /** set: encrypted to the device's signed prekey with this id (section 26); absent: to its identity key (section 3) */
  prekeyId: z.number().int().min(1).max(PREKEY.maxId).optional(),
  ephemeralPublicKey: x25519PublicKeySchema,
  nonce: nonceSchema,
  ciphertext: ciphertextSchema,
});
export type Envelope = z.infer<typeof envelopeSchema>;

/** Group message: ONE ciphertext under the sender's sender-key chain. */
export const groupPayloadSchema = z.object({
  senderKeyEpoch: z.number().int().min(0),
  chainIndex: z.number().int().min(0),
  nonce: nonceSchema,
  ciphertext: ciphertextSchema,
  signature: ed25519SignatureSchema,
});
export type GroupPayload = z.infer<typeof groupPayloadSchema>;

export const disappearingSecondsSchema = z
  .number()
  .int()
  .refine((n) => (LIMITS.disappearingPresets as readonly number[]).includes(n), 'unsupported timer');

export const sendDirectMessageSchema = z.object({
  clientId: z.string().min(8).max(64),
  to: objectIdSchema,
  class: z.enum(MESSAGE_CLASSES),
  envelopes: z.array(envelopeSchema).min(1).max(LIMITS.maxEnvelopesPerMessage),
  expiresInSeconds: disappearingSecondsSchema.optional(),
});
export type SendDirectMessage = z.infer<typeof sendDirectMessageSchema>;

export const sendGroupMessageSchema = z.object({
  clientId: z.string().min(8).max(64),
  groupId: objectIdSchema,
  class: z.enum(MESSAGE_CLASSES),
  payload: groupPayloadSchema,
  expiresInSeconds: disappearingSecondsSchema.optional(),
});
export type SendGroupMessage = z.infer<typeof sendGroupMessageSchema>;

export const syncRequestSchema = z.object({
  afterSeq: z.number().int().min(0),
  limit: z.number().int().min(1).max(LIMITS.maxSyncBatch).default(LIMITS.maxSyncBatch),
});
export type SyncRequest = z.infer<typeof syncRequestSchema>;

export const ackDeliveredSchema = z.object({
  seqs: z.array(z.number().int().min(1)).min(1).max(LIMITS.maxSyncBatch),
});

export const markReadSchema = z.object({
  conversationId: z.string().min(1).max(80),
  upToSeq: z.number().int().min(1),
});

export const typingSchema = z.object({ to: objectIdSchema, isTyping: z.boolean() });

/** Device public material uploaded after login (Phase 2). */
export const registerDeviceSchema = z.object({
  deviceId: uuidSchema,
  name: z.string().min(1).max(60),
  platform: z.enum(PLATFORMS),
  identityKey: x25519PublicKeySchema,
  signingKey: ed25519PublicKeySchema,
  /** Ed25519 signature (by signingKey) over the identityKey bytes */
  identityKeySignature: ed25519SignatureSchema,
  /** rotating signed prekey (Phase 13); an app without it keeps working with identity-key envelopes */
  signedPrekey: signedPrekeySchema.optional(),
  fcmToken: z.string().min(10).max(4096).optional(),
});
export type RegisterDevice = z.infer<typeof registerDeviceSchema>;

/**
 * `PATCH /api/devices/push-token` (Phase 6). `token` is the Expo push token of THIS device
 * (`ExponentPushToken[...]`), stored in `Device.fcmToken`; `null` unregisters the device from push.
 */
export const EXPO_PUSH_TOKEN_REGEX = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{8,200}\]$/;
export const pushTokenSchema = z.object({
  token: z.string().regex(EXPO_PUSH_TOKEN_REGEX, 'Invalid push token').nullable(),
});
export type PushTokenRequest = z.infer<typeof pushTokenSchema>;

export const deliveryStatusSchema = z.enum(DELIVERY_STATUSES);
