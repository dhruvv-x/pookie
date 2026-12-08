import { z } from 'zod';
import type { ScheduleStatus } from './constants';
import { LIMITS } from './constants';
import { disappearingSecondsSchema, envelopeSchema, groupPayloadSchema, objectIdSchema } from './schemas';

/** Scheduled messages (docs/PROTOCOL.md section 24). */
export const SCHEDULE_LIMITS = {
  minDelaySeconds: 30,
  maxDelayDays: 30,
  maxPendingPerUser: 100,
} as const;

/** Why a scheduled message was not sent. Shown to the user, who must re-encrypt and schedule again. */
export const SCHEDULE_FAILURE_REASONS = [
  'device_set_changed',
  'epoch_changed',
  'recipient_no_devices',
  'recipient_not_found',
  'group_not_found',
  'forbidden',
  'sender_device_revoked',
  'invalid',
  'internal',
] as const;
export type ScheduleFailureReason = (typeof SCHEDULE_FAILURE_REASONS)[number];

const common = {
  clientId: z.string().min(8).max(64),
  /** only content can be scheduled, never a control message */
  class: z.enum(['text', 'media']),
  expiresInSeconds: disappearingSecondsSchema.optional(),
  /** ISO time in UTC */
  scheduledFor: z.string().datetime(),
};

export const scheduleMessageSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('direct'),
    to: objectIdSchema,
    envelopes: z.array(envelopeSchema).min(1).max(LIMITS.maxEnvelopesPerMessage),
    ...common,
  }),
  z.object({
    kind: z.literal('group'),
    groupId: objectIdSchema,
    payload: groupPayloadSchema,
    ...common,
  }),
]);
export type ScheduleMessage = z.infer<typeof scheduleMessageSchema>;

/** What the server returns about one scheduled message. Never contains ciphertext. */
export interface ScheduledItem {
  clientId: string;
  kind: 'direct' | 'group';
  to?: string;
  groupId?: string;
  class: 'text' | 'media';
  scheduledFor: string;
  status: ScheduleStatus;
  failureReason?: string;
  sentAt?: string;
}
