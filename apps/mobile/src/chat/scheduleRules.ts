import { SCHEDULE_LIMITS } from '@pookie/shared';

/** Local rules for scheduled messages (docs/PROTOCOL.md section 24.1). Pure logic, no network, no database. */

export type ScheduleWindowError = 'invalid' | 'too_soon' | 'too_far';

/** Same window as the server (30 seconds to 30 days from now). The server stays the judge; this only fails early. */
export function checkScheduleWindow(now: Date, when: Date): ScheduleWindowError | null {
  const t = when.getTime();
  if (!Number.isFinite(t)) return 'invalid';
  const delta = t - now.getTime();
  if (delta < SCHEDULE_LIMITS.minDelaySeconds * 1000) return 'too_soon';
  if (delta > SCHEDULE_LIMITS.maxDelayDays * 86_400_000) return 'too_far';
  return null;
}

export function scheduleWindowMessage(err: ScheduleWindowError): string {
  switch (err) {
    case 'invalid':
      return 'Choose a valid date and time.';
    case 'too_soon':
      return `Choose a time at least ${SCHEDULE_LIMITS.minDelaySeconds} seconds from now.`;
    case 'too_far':
      return `You can schedule at most ${SCHEDULE_LIMITS.maxDelayDays} days ahead.`;
  }
}

/** Plain-language reason shown next to a failed scheduled message. Unknown reasons get a generic text. */
export function scheduleFailureText(reason: string | null | undefined): string {
  switch (reason) {
    case 'device_set_changed':
      return 'The devices of this chat changed. Schedule it again.';
    case 'epoch_changed':
      return 'The group members changed. Schedule it again.';
    case 'recipient_no_devices':
      return 'The recipient has no device that can receive it.';
    case 'recipient_not_found':
      return 'The recipient no longer exists.';
    case 'group_not_found':
      return 'The group no longer exists.';
    case 'forbidden':
      return 'You are no longer a member of this group.';
    case 'sender_device_revoked':
      return 'This device was logged out before the message was sent.';
    case 'internal':
      return 'The server could not send it. Schedule it again.';
    default:
      return 'The message could not be sent. Schedule it again.';
  }
}

export type LocalScheduleStatus = 'pending' | 'failed';
export type ServerScheduleStatus = 'pending' | 'sent' | 'cancelled' | 'failed';

export type ScheduleAction =
  | { type: 'keep' }
  | { type: 'materialize'; sentAt?: string }
  | { type: 'fail'; reason: string }
  | { type: 'delete' };

/**
 * What to do with a local scheduled row when the server reports its status (event or list).
 *  - sent      -> the row becomes a normal sent message (also when the row was locally marked failed earlier)
 *  - failed    -> keep the row, mark it failed with the reason
 *  - cancelled -> drop the row
 *  - pending   -> nothing changes
 */
export function decideScheduleOutcome(server: {
  status: ServerScheduleStatus;
  failureReason?: string;
  sentAt?: string;
}): ScheduleAction {
  switch (server.status) {
    case 'sent':
      return server.sentAt ? { type: 'materialize', sentAt: server.sentAt } : { type: 'materialize' };
    case 'failed':
      return { type: 'fail', reason: server.failureReason ?? 'unknown' };
    case 'cancelled':
      return { type: 'delete' };
    case 'pending':
      return { type: 'keep' };
  }
}

/** Time of a sent scheduled message in the chat: the server's `sentAt` when known, else when the phone found out. */
export function sentTimeFor(action: { sentAt?: string }, nowIso: string): string {
  if (action.sentAt && Number.isFinite(Date.parse(action.sentAt))) return new Date(action.sentAt).toISOString();
  return nowIso;
}

export interface SchedulePreset {
  key: string;
  label: string;
  date: Date;
}

/** Quick time choices (local time) so no native date picker is needed. Only choices inside the allowed window are returned. */
export function schedulePresets(now: Date): SchedulePreset[] {
  const at = (days: number, hour: number): Date => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(hour, 0, 0, 0);
    return d;
  };
  const all: SchedulePreset[] = [
    { key: 'in1h', label: 'In 1 hour', date: new Date(now.getTime() + 3_600_000) },
    { key: 'tonight', label: 'Today 9:00 PM', date: at(0, 21) },
    { key: 'tomorrow9', label: 'Tomorrow 9:00 AM', date: at(1, 9) },
    { key: 'tomorrow18', label: 'Tomorrow 6:00 PM', date: at(1, 18) },
    { key: 'week', label: 'In 1 week, 9:00 AM', date: at(7, 9) },
  ];
  return all.filter((p) => checkScheduleWindow(now, p.date) === null && (p.key === 'in1h' || p.date.getTime() - now.getTime() > 5 * 60_000));
}
