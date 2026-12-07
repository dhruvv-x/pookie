import { z } from 'zod';
import { REPORT_REASONS } from './constants';
import { objectIdSchema } from './schemas';

export const userIdParamSchema = z.object({ id: objectIdSchema });

export const reportEvidenceSchema = z.object({
  messageId: z.string().min(1).max(64),
  sentAt: z.string().datetime(),
  plaintext: z.string().max(4000),
});

/** `POST /api/users/:id/report` (PROTOCOL.md section 21). Evidence is only what the reporter chose to attach. */
export const reportUserSchema = z.object({
  reason: z.enum(REPORT_REASONS),
  note: z.string().trim().max(1000).optional(),
  evidence: z.array(reportEvidenceSchema).max(10).optional(),
});
export type ReportUserInput = z.infer<typeof reportUserSchema>;

export interface BlockedUser {
  id: string;
  displayName: string;
  blockedAt: string;
}
