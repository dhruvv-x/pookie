/** Bump when the wire format in docs/PROTOCOL.md changes incompatibly. */
export const PROTOCOL_VERSION = 1;

/**
 * Coarse message classes. The server sees ONLY this, never the real type
 * (image / voice / poll / location ... live inside the encrypted payload).
 */
export const MESSAGE_CLASSES = ['text', 'media', 'control'] as const;
export type MessageClass = (typeof MESSAGE_CLASSES)[number];

export const MESSAGE_KINDS = ['direct', 'group'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const DELIVERY_STATUSES = ['sent', 'delivered', 'read'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export const GROUP_ROLES = ['owner', 'admin', 'member'] as const;
export type GroupRole = (typeof GROUP_ROLES)[number];

export const PRIVACY_LEVELS = ['everyone', 'contacts', 'nobody'] as const;
export type PrivacyLevel = (typeof PRIVACY_LEVELS)[number];

export const REPORT_REASONS = ['spam', 'abuse', 'harassment', 'illegal', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const SCHEDULE_STATUSES = ['pending', 'sent', 'cancelled', 'failed'] as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];

export const MEDIA_STATUSES = ['pending', 'uploading', 'complete', 'deleted'] as const;
export type MediaStatus = (typeof MEDIA_STATUSES)[number];

export const PLATFORMS = ['android', 'ios'] as const;
export type Platform = (typeof PLATFORMS)[number];

export const LIMITS = {
  /** base64 length of one message ciphertext (about 1.5 MB raw) */
  maxCiphertextB64: 2_000_000,
  maxEnvelopesPerMessage: 50,
  maxGroupMembers: 256,
  maxDevicesPerUser: 5,
  maxDisplayNameLength: 40,
  maxAboutLength: 140,
  maxGroupNameLength: 60,
  /** 5 MiB per multipart chunk (S3 minimum part size) */
  mediaChunkBytes: 5 * 1024 * 1024,
  maxMediaBytes: 100 * 1024 * 1024,
  maxSyncBatch: 200,
  /** disappearing-message presets, seconds (0 = off) */
  disappearingPresets: [0, 86_400, 604_800, 7_776_000],
} as const;

export const KEY_SIZES = {
  x25519PublicKey: 32,
  ed25519PublicKey: 32,
  ed25519Signature: 64,
  xchachaNonce: 24,
} as const;
