import {
  SCHEDULE_FAILURE_REASONS,
  SCHEDULE_LIMITS,
  scheduleMessageSchema,
} from '@pookie/shared';
import type { ScheduleMessage, ScheduledItem } from '@pookie/shared';
import type { DeviceStore, NewScheduled, ScheduledRecord, ScheduledStore } from '../stores/types';
import { AppError, badRequest } from '../utils/errors';
import type { AuthContext } from './authn';
import { sendDirect, sendGroup } from './messaging';
import type { MessagingDeps } from './messaging';

/** Scheduled messages (docs/PROTOCOL.md section 24). The server only stores and releases ciphertext. */
export interface ScheduledDeps {
  scheduled: ScheduledStore;
  devices: DeviceStore;
  now?: () => Date;
}

const clock = (d: { now?: () => Date }): Date => (d.now ? d.now() : new Date());
const LIST_DAYS = 7;

export function toScheduledItem(r: ScheduledRecord): ScheduledItem {
  return {
    clientId: r.clientId,
    kind: r.kind,
    ...(r.to ? { to: r.to } : {}),
    ...(r.group ? { groupId: r.group } : {}),
    class: r.class,
    scheduledFor: r.scheduledFor.toISOString(),
    status: r.status,
    ...(r.failureReason ? { failureReason: r.failureReason } : {}),
    ...(r.sentAt ? { sentAt: r.sentAt.toISOString() } : {}),
  };
}

function parseBody(raw: unknown): ScheduleMessage {
  const r = scheduleMessageSchema.safeParse(raw);
  if (!r.success) throw badRequest('Invalid payload');
  return r.data;
}

function checkWindow(when: Date, now: Date): void {
  const delta = when.getTime() - now.getTime();
  if (delta < SCHEDULE_LIMITS.minDelaySeconds * 1000) {
    throw new AppError(400, 'Choose a time further in the future', 'schedule_too_soon');
  }
  if (delta > SCHEDULE_LIMITS.maxDelayDays * 86_400_000) {
    throw new AppError(400, 'Choose a time within the next 30 days', 'schedule_too_far');
  }
}

async function senderDeviceUuid(deps: ScheduledDeps, ctx: AuthContext): Promise<string> {
  const device = await deps.devices.findActiveById(ctx.deviceDbId);
  if (!device || device.userId !== ctx.userId) throw new AppError(401, 'Session ended', 'session_revoked');
  return device.deviceId;
}

function toNew(msg: ScheduleMessage, owner: string, senderDevice: string): NewScheduled {
  return {
    owner,
    senderDevice,
    clientId: msg.clientId,
    kind: msg.kind,
    ...(msg.kind === 'direct' ? { to: msg.to, envelopes: msg.envelopes } : { group: msg.groupId, groupPayload: msg.payload }),
    class: msg.class,
    ...(msg.expiresInSeconds ? { expiresInSeconds: msg.expiresInSeconds } : {}),
    scheduledFor: new Date(msg.scheduledFor),
  };
}

/** Stores the ciphertext until `scheduledFor`. Idempotent on (owner, clientId). */
export async function scheduleMessage(
  deps: ScheduledDeps,
  ctx: AuthContext,
  raw: unknown,
): Promise<{ item: ScheduledItem; created: boolean }> {
  const msg = parseBody(raw);
  if (msg.kind === 'direct' && msg.to === ctx.userId) throw badRequest('Cannot message yourself');
  checkWindow(new Date(msg.scheduledFor), clock(deps));
  const senderDevice = await senderDeviceUuid(deps, ctx);
  const existing = await deps.scheduled.find(ctx.userId, msg.clientId);
  if (existing) {
    if (existing.status !== 'pending') throw new AppError(409, 'This message was already handled', 'already_handled');
    return { item: toScheduledItem(existing), created: false };
  }
  if ((await deps.scheduled.countPending(ctx.userId)) >= SCHEDULE_LIMITS.maxPendingPerUser) {
    throw new AppError(409, 'Too many scheduled messages', 'too_many_scheduled');
  }
  const { record, created } = await deps.scheduled.create(toNew(msg, ctx.userId, senderDevice));
  return { item: toScheduledItem(record), created };
}

/** Edit: new ciphertext and/or time for a pending item. The recipient or group cannot change. */
export async function replaceScheduled(
  deps: ScheduledDeps,
  ctx: AuthContext,
  clientId: string,
  raw: unknown,
): Promise<ScheduledItem> {
  const msg = parseBody(raw);
  if (msg.clientId !== clientId) throw badRequest('clientId does not match');
  const now = clock(deps);
  checkWindow(new Date(msg.scheduledFor), now);
  const existing = await deps.scheduled.find(ctx.userId, clientId);
  if (!existing) throw new AppError(404, 'Scheduled message not found', 'not_found');
  const sameTarget =
    existing.kind === msg.kind && (msg.kind === 'direct' ? existing.to === msg.to : existing.group === msg.groupId);
  if (!sameTarget) throw badRequest('Recipient cannot be changed');
  const senderDevice = await senderDeviceUuid(deps, ctx);
  if (existing.senderDevice !== senderDevice) throw new AppError(409, 'Edit it on the device that created it', 'wrong_device');
  const updated = await deps.scheduled.replace(
    ctx.userId,
    clientId,
    {
      class: msg.class,
      scheduledFor: new Date(msg.scheduledFor),
      ...(msg.kind === 'direct' ? { envelopes: msg.envelopes } : { groupPayload: msg.payload }),
      ...(msg.expiresInSeconds ? { expiresInSeconds: msg.expiresInSeconds } : {}),
    },
    now,
  );
  if (!updated) throw new AppError(409, 'This message is no longer pending', 'not_pending');
  return toScheduledItem(updated);
}

/** Cancel. Idempotent; a message that was already sent cannot be cancelled. */
export async function cancelScheduled(deps: ScheduledDeps, ctx: AuthContext, clientId: string): Promise<ScheduledItem> {
  const rec = await deps.scheduled.cancel(ctx.userId, clientId);
  if (!rec) throw new AppError(404, 'Scheduled message not found', 'not_found');
  if (rec.status === 'sent') throw new AppError(409, 'Already sent', 'already_sent');
  return toScheduledItem(rec);
}

export async function listScheduled(deps: ScheduledDeps, ctx: AuthContext): Promise<ScheduledItem[]> {
  const since = new Date(clock(deps).getTime() - LIST_DAYS * 86_400_000);
  return (await deps.scheduled.listRecent(ctx.userId, since)).map(toScheduledItem);
}

// ------------------------------------------------------------------ release

export interface ReleaseDeps {
  scheduled: ScheduledStore;
  messaging: MessagingDeps;
  now?: () => Date;
}

const LEASE_MS = 120_000;
const MAX_ATTEMPTS = 5;
const BATCH = 50;

function failureReasonOf(err: AppError): string {
  if (err.code === 'session_revoked') return 'sender_device_revoked';
  return (SCHEDULE_FAILURE_REASONS as readonly string[]).includes(err.code) ? err.code : 'invalid';
}

async function finish(
  deps: ReleaseDeps,
  rec: ScheduledRecord,
  outcome: { status: 'sent' } | { status: 'failed'; reason: string },
): Promise<void> {
  const now = clock(deps);
  if (outcome.status === 'sent') await deps.scheduled.markSent(rec.id, now);
  else await deps.scheduled.markFailed(rec.id, outcome.reason, now);
  deps.messaging.notifier.scheduleChanged?.(rec.owner, {
    clientId: rec.clientId,
    status: outcome.status,
    ...(outcome.status === 'failed' ? { failureReason: outcome.reason } : {}),
  });
}

/**
 * Sends one leased item through the NORMAL send path, so every rule still applies (exact device set, sender key
 * epoch, blocks, retention). The send is idempotent on (sender, clientId): a crash after sending and before
 * marking the item sent leads to a harmless second attempt.
 */
async function releaseOne(deps: ReleaseDeps, rec: ScheduledRecord): Promise<void> {
  const device = await deps.messaging.devices.findByDeviceUuid(rec.senderDevice);
  if (!device || device.revokedAt || device.userId !== rec.owner) {
    await finish(deps, rec, { status: 'failed', reason: 'sender_device_revoked' });
    return;
  }
  const ctx: AuthContext = { userId: rec.owner, deviceDbId: device.id };
  const common = {
    clientId: rec.clientId,
    class: rec.class,
    ...(rec.expiresInSeconds ? { expiresInSeconds: rec.expiresInSeconds } : {}),
  };
  try {
    if (rec.kind === 'direct') {
      await sendDirect(deps.messaging, ctx, { ...common, to: rec.to, envelopes: rec.envelopes });
    } else {
      await sendGroup(deps.messaging, ctx, { ...common, groupId: rec.group, payload: rec.groupPayload });
    }
  } catch (err) {
    if (err instanceof AppError && err.status < 500) {
      await finish(deps, rec, { status: 'failed', reason: failureReasonOf(err) });
      return;
    }
    const attempts = rec.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await finish(deps, rec, { status: 'failed', reason: 'internal' });
    } else {
      await deps.scheduled.retryLater(rec.id, attempts, new Date(clock(deps).getTime() + attempts * 60_000));
    }
    return;
  }
  await finish(deps, rec, { status: 'sent' });
}

/** Releases everything that is due (one worker tick). Returns how many items were handled. */
export async function releaseDue(deps: ReleaseDeps): Promise<number> {
  let handled = 0;
  while (handled < BATCH) {
    const rec = await deps.scheduled.claimDue(clock(deps), LEASE_MS);
    if (!rec) break;
    await releaseOne(deps, rec);
    handled++;
  }
  return handled;
}
