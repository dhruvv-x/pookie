import { z } from 'zod';
import { CONTROL_TYPES, LIMITS } from './constants';
import { disappearingSecondsSchema, objectIdSchema } from './schemas';

/**
 * The PLAINTEXT payload `P` that is encrypted inside every envelope (docs/PROTOCOL.md section 3 and 18).
 * The server never sees any of this. Receivers MUST parse with `payloadSchema` before trusting a field.
 *
 * A message is referred to by its `clientId` (`ref`): it is identical in every copy of the message
 * (sender's devices and recipient's devices) and is already the idempotency key.
 */
const refSchema = z.string().min(8).max(64);

/** Quote shown above a reply. `preview` is a truncated copy of the original, so the quote survives deletes/expiry. */
export const replyRefSchema = z.object({
  ref: refSchema,
  senderId: objectIdSchema,
  preview: z.string().max(LIMITS.maxReplyPreviewChars * 2),
});
export type ReplyRef = z.infer<typeof replyRefSchema>;

/** Fields every content payload may carry. */
const contentExtras = {
  replyTo: replyRefSchema.optional(),
  /** true when the sender forwarded this message from another chat (the origin is NOT disclosed) */
  forwarded: z.literal(true).optional(),
  /** the conversation's disappearing timer (seconds) when this message was sent; 0/absent = keep */
  ttl: disappearingSecondsSchema.optional(),
};

export const mediaKindSchema = z.enum(['image', 'video', 'audio', 'file']);

/** How an `image` media message is shown: as a sticker or as an animated GIF (docs/PROTOCOL.md section 25). */
export const mediaDisplaySchema = z.enum(['sticker', 'gif']);
export type MediaDisplay = z.infer<typeof mediaDisplaySchema>;

export const textPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('text'),
  text: z.string().min(1).max(LIMITS.maxTextChars),
  ...contentExtras,
});

export const mediaPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('media'),
  mediaKind: mediaKindSchema,
  mediaId: z.string().min(1).max(100),
  fileKey: z.string().min(1).max(100),
  nonce: z.string().min(1).max(100),
  mime: z.string().max(200),
  name: z.string().max(300),
  size: z.number().int().min(0),
  durationMs: z.number().int().min(0).optional(),
  caption: z.string().max(LIMITS.maxTextChars).optional(),
  /** sticker / GIF presentation of an image (section 25); absent = an ordinary media message */
  display: mediaDisplaySchema.optional(),
  width: z.number().int().min(1).max(LIMITS.maxDisplayDimension).optional(),
  height: z.number().int().min(1).max(LIMITS.maxDisplayDimension).optional(),
  ...contentExtras,
});

export const contactPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('contact'),
  name: z.string().max(200),
  phone: z.string().max(60).optional(),
  email: z.string().max(320).optional(),
  ...contentExtras,
});

export const locationPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('location'),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  label: z.string().max(200).optional(),
  liveUntil: z.string().max(40).optional(),
  ...contentExtras,
});

/** A poll (class `text` on the wire). Options are identified by their index; a poll is immutable. docs/PROTOCOL.md section 23. */
export const pollPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('poll'),
  question: z.string().trim().min(1).max(LIMITS.maxPollQuestionChars),
  options: z
    .array(z.string().trim().min(1).max(LIMITS.maxPollOptionChars))
    .min(LIMITS.minPollOptions)
    .max(LIMITS.maxPollOptions),
  /** true = a voter may pick several options */
  multi: z.boolean(),
  ...contentExtras,
});

/** control: replace the text of one of the SENDER'S OWN text messages. */
export const editPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('edit'),
  target: refSchema,
  text: z.string().min(1).max(LIMITS.maxTextChars),
});

/** control: "delete for everyone" of one of the SENDER'S OWN messages. (Delete for me is local only.) */
export const deletePayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('delete'),
  target: refSchema,
});

/** control: one reaction per (reactor, message). `emoji: null` removes it. */
export const reactionPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('reaction'),
  target: refSchema,
  emoji: z.string().min(1).max(16).nullable(),
});

/** control: the conversation's disappearing timer changed (both sides apply it to FUTURE messages). */
export const timerPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('timer'),
  seconds: disappearingSecondsSchema,
});

/** control: the sender's vote on a poll. `choices` are option indexes; `[]` withdraws the vote. Last-writer-wins per voter. */
export const pollVotePayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('poll_vote'),
  target: refSchema,
  choices: z.array(z.number().int().min(0).max(LIMITS.maxPollOptions - 1)).max(LIMITS.maxPollOptions),
});

export const payloadSchema = z.discriminatedUnion('type', [
  textPayloadSchema,
  mediaPayloadSchema,
  contactPayloadSchema,
  locationPayloadSchema,
  pollPayloadSchema,
  editPayloadSchema,
  deletePayloadSchema,
  reactionPayloadSchema,
  timerPayloadSchema,
  pollVotePayloadSchema,
]);

export type PlaintextPayload = z.infer<typeof payloadSchema>;
export type PollPayload = z.infer<typeof pollPayloadSchema>;
export type PollVotePayload = z.infer<typeof pollVotePayloadSchema>;
export type ContentPayload = Extract<PlaintextPayload, { type: 'text' | 'media' | 'contact' | 'location' | 'poll' }>;
export type ControlPayload = Extract<PlaintextPayload, { type: (typeof CONTROL_TYPES)[number] }>;

export function isControlPayload(p: PlaintextPayload): p is ControlPayload {
  return (CONTROL_TYPES as readonly string[]).includes(p.type);
}

/** The coarse class the server is allowed to see (docs/PROTOCOL.md section 4). */
export function wireClassFor(p: PlaintextPayload): 'text' | 'media' | 'control' {
  if (isControlPayload(p)) return 'control';
  return p.type === 'media' ? 'media' : 'text';
}

const STICKER_MIMES: readonly string[] = ['image/webp', 'image/png'];

/**
 * Why a media payload may NOT be shown as a sticker / GIF, or `null` when it may (docs/PROTOCOL.md section 25.1).
 * Used by the sender before upload and by receivers before they trust `display`. `display === undefined` is always fine.
 */
export function displayProblem(p: {
  display?: MediaDisplay | undefined;
  mediaKind: string;
  mime: string;
  size: number;
  width?: number | undefined;
  height?: number | undefined;
}): string | null {
  if (p.display === undefined) return null;
  if (p.mediaKind !== 'image') return 'only an image can be a sticker or GIF';
  if (p.width === undefined || p.height === undefined) return 'width and height are required';
  const mime = p.mime.toLowerCase();
  if (p.display === 'sticker') {
    if (!STICKER_MIMES.includes(mime)) return 'a sticker must be a WebP or PNG image';
    if (p.size > LIMITS.maxStickerBytes) return 'a sticker must be 1 MB or smaller';
    return null;
  }
  if (mime !== 'image/gif') return 'a GIF must be a GIF image';
  if (p.size > LIMITS.maxMediaBytes) return 'this GIF is too large';
  return null;
}

/** The display a RECEIVER applies: `display` when it passes `displayProblem`, else `undefined` (shown as plain media). */
export function effectiveDisplay(p: Extract<PlaintextPayload, { type: 'media' }>): MediaDisplay | undefined {
  return p.display !== undefined && displayProblem(p) === null ? p.display : undefined;
}

/** One-line summary used for the chat list, reply previews and notifications-free UI. Plain ASCII-safe emoji escapes. */
export function summarizeContent(p: ContentPayload): string {
  switch (p.type) {
    case 'text':
      return p.text;
    case 'media':
      if (effectiveDisplay(p) === 'sticker') return 'Sticker';
      if (effectiveDisplay(p) === 'gif') return 'GIF';
      if (p.mediaKind === 'image') return p.caption ? `\u{1F4F7} ${p.caption}` : '\u{1F4F7} Photo';
      if (p.mediaKind === 'video') return p.caption ? `\u{1F3A5} ${p.caption}` : '\u{1F3A5} Video';
      if (p.mediaKind === 'audio') return '\u{1F3A4} Voice note';
      return `\u{1F4C4} ${p.name}`;
    case 'contact':
      return `\u{1F464} Contact: ${p.name}`;
    case 'location':
      return p.liveUntil ? '\u{1F4CD} Live location' : `\u{1F4CD} ${p.label || 'Location'}`;
    case 'poll':
      return `\u{1F4CA} ${p.question}`;
  }
}

export function truncatePreview(text: string, max: number = LIMITS.maxReplyPreviewChars): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
