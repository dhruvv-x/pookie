import { reportUserSchema } from '@pookie/shared';
import type { BlockedUser } from '@pookie/shared';
import type { BlockStore, ReportStore, UserStore } from '../stores/types';
import { badRequest, notFound } from '../utils/errors';

export interface ModerationDeps {
  users: Pick<UserStore, 'findById'>;
  blocks: BlockStore;
  reports: ReportStore;
  now?: () => Date;
}

const clock = (d: ModerationDeps) => (d.now ? d.now() : new Date());

async function requireOtherUser(deps: ModerationDeps, actorId: string, targetId: string) {
  if (actorId === targetId) throw badRequest('You cannot do this to yourself');
  const target = await deps.users.findById(targetId);
  if (!target) throw notFound('User not found');
  return target;
}

/** Idempotent. Unknown users and yourself are rejected. */
export async function blockUser(deps: ModerationDeps, actorId: string, targetId: string): Promise<{ blocked: true }> {
  await requireOtherUser(deps, actorId, targetId);
  await deps.blocks.add(actorId, targetId, clock(deps));
  return { blocked: true };
}

/** Idempotent: removing a block that does not exist is fine, and so is an id that no longer exists. */
export async function unblockUser(deps: ModerationDeps, actorId: string, targetId: string): Promise<{ blocked: false }> {
  await deps.blocks.remove(actorId, targetId);
  return { blocked: false };
}

export async function listBlockedUsers(deps: ModerationDeps, actorId: string): Promise<BlockedUser[]> {
  const rows = await deps.blocks.list(actorId);
  const out: BlockedUser[] = [];
  for (const r of rows) {
    const u = await deps.users.findById(r.userId);
    out.push({ id: r.userId, displayName: u?.displayName ?? 'Deleted user', blockedAt: r.createdAt.toISOString() });
  }
  return out;
}

/** The report holds only what the reporter chose to attach (PROTOCOL.md section 21). */
export async function reportUser(
  deps: ModerationDeps,
  actorId: string,
  targetId: string,
  body: unknown,
): Promise<{ id: string }> {
  const input = reportUserSchema.parse(body);
  await requireOtherUser(deps, actorId, targetId);
  return deps.reports.create({
    reporter: actorId,
    reportedUser: targetId,
    reason: input.reason,
    ...(input.note ? { note: input.note } : {}),
    evidence: (input.evidence ?? []).map((e) => ({ messageId: e.messageId, sentAt: new Date(e.sentAt), plaintext: e.plaintext })),
  });
}
