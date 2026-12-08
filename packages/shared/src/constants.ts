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
  maxGroupDescriptionLength: 500,
  /** receivers keep at most this many skipped message keys per sender chain (docs/PROTOCOL.md section 19) */
  maxSkippedKeys: 200,
  /** 5 MiB per multipart chunk (S3 minimum part size) */
  mediaChunkBytes: 5 * 1024 * 1024,
  maxMediaBytes: 100 * 1024 * 1024,
  maxSyncBatch: 200,
  /** disappearing-message presets, seconds (0 = off) */
  disappearingPresets: [0, 86_400, 604_800, 7_776_000],
  /** max characters of one text message / edit (inside the encrypted payload) */
  maxTextChars: 20_000,
  /** quoted preview length stored inside a reply */
  maxReplyPreviewChars: 140,
  /** the UI only offers "Edit" for this long after sending (receivers do not enforce it) */
  editWindowSeconds: 15 * 60,
  /** polls (docs/PROTOCOL.md section 23) */
  maxPollQuestionChars: 200,
  maxPollOptionChars: 100,
  minPollOptions: 2,
  maxPollOptions: 12,
  /** stickers and GIFs (docs/PROTOCOL.md section 25) */
  maxStickerBytes: 1024 * 1024,
  maxDisplayDimension: 4096,
  maxSavedStickers: 200,
  maxRecentStickers: 30,
} as const;

/** Timers offered in the app (Phase 7). The wire also accepts 90 days. */
export const DISAPPEARING_UI_PRESETS = [
  { seconds: 0, label: 'Off' },
  { seconds: 86_400, label: '24 hours' },
  { seconds: 604_800, label: '7 days' },
] as const;

/** Payload types that travel as `class: "control"` (never shown as chat bubbles). */
export const CONTROL_TYPES = ['edit', 'delete', 'reaction', 'timer', 'poll_vote'] as const;
export type ControlType = (typeof CONTROL_TYPES)[number];

export const KEY_SIZES = {
  x25519PublicKey: 32,
  ed25519PublicKey: 32,
  ed25519Signature: 64,
  xchachaNonce: 24,
} as const;

/** Rotating signed prekeys (docs/PROTOCOL.md section 26). */
export const PREKEY = {
  /** a device rotates its signed prekey when the current one is this old */
  rotateDays: 7,
  /** the server accepts a RETIRED prekey id this long after it was retired */
  acceptRetiredSeconds: 24 * 60 * 60,
  /** a device deletes a retired private key only this long after retirement (window + clock margin) */
  deleteAfterSeconds: 25 * 60 * 60,
  maxId: 0xffffffff,
} as const;
