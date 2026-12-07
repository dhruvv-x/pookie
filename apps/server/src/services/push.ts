import { logger } from '../config/logger';
import type { DeviceStore } from '../stores/types';

/**
 * Wake-up pushes (PROTOCOL.md section 10).
 *
 * The payload is ALWAYS the same constant: `{ data: { type: "sync" }, priority: "high" }`. It has no title, no body,
 * no sender, no conversation id and no message id, so the push provider (Expo, FCM, APNs) learns nothing about the
 * content. The app wakes up, runs `sync:request`, decrypts locally and decides itself whether to notify.
 */
export interface PushSender {
  /** Wake every active device of `userId` that has a push token (except `exceptDeviceDbId`). Fire and forget. */
  wake(userId: string, exceptDeviceDbId?: string): void;
}

export const EXPO_PUSH_ENDPOINT = 'https://exp.host/--/api/v2/push/send';
/** Expo accepts at most 100 messages per request. */
const BATCH_SIZE = 100;
/** A wake-up that could not be delivered within an hour is useless: the next app start syncs anyway. */
const TTL_SECONDS = 3600;

export interface ExpoPushMessage {
  to: string;
  data: { type: 'sync' };
  priority: 'high';
  ttl: number;
  /** iOS: delivers as a silent background notification (content-available). */
  _contentAvailable: true;
}

/** The ONE payload shape ever sent. Exported so tests can assert that nothing else leaks in. */
export function buildWakeMessage(token: string): ExpoPushMessage {
  return { to: token, data: { type: 'sync' }, priority: 'high', ttl: TTL_SECONDS, _contentAvailable: true };
}

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface ExpoPushOptions {
  devices: DeviceStore;
  accessToken?: string;
  /** Pushes are silently skipped (tests, or no FCM credentials yet). */
  disabled?: boolean;
  /** Bursts of messages to one user collapse into one leading + one trailing push per window. */
  coalesceMs?: number;
  endpoint?: string;
  fetchFn?: FetchLike;
}

interface Ticket {
  status?: string;
  details?: { error?: string };
}

export function createExpoPushSender(opts: ExpoPushOptions): PushSender {
  const coalesceMs = opts.coalesceMs ?? 3000;
  const endpoint = opts.endpoint ?? EXPO_PUSH_ENDPOINT;
  const doFetch: FetchLike = opts.fetchFn ?? ((url, init) => fetch(url, init));

  async function send(userId: string, except?: string): Promise<void> {
    const devices = await opts.devices.listActive(userId);
    const tokens = devices.filter((d) => d.fcmToken && d.id !== except).map((d) => d.fcmToken as string);
    for (let i = 0; i < tokens.length; i += BATCH_SIZE) {
      const batch = tokens.slice(i, i + BATCH_SIZE);
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json',
      };
      if (opts.accessToken) headers['authorization'] = `Bearer ${opts.accessToken}`;
      const res = await doFetch(endpoint, { method: 'POST', headers, body: JSON.stringify(batch.map(buildWakeMessage)) });
      if (!res.ok) {
        logger.warn({ status: res.status }, 'push request rejected');
        continue;
      }
      const body = (await res.json()) as { data?: Ticket[] };
      // Tickets come back in request order. A dead token is forgotten so we stop pushing to it.
      for (const [idx, ticket] of (body.data ?? []).entries()) {
        const token = batch[idx];
        if (token && ticket.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
          await opts.devices.clearPushToken(token);
        }
      }
    }
  }

  const windows = new Map<string, { pending: boolean; except: string | undefined }>();

  function run(userId: string, except: string | undefined): void {
    send(userId, except).catch((err: unknown) => {
      // Push is best effort: the message is already stored and live over the socket / next sync.
      logger.warn({ err: (err as Error).message }, 'push failed');
    });
  }

  return {
    wake(userId, exceptDeviceDbId) {
      if (opts.disabled) return;
      const key = exceptDeviceDbId ? `${userId}|${exceptDeviceDbId}` : userId;
      const open = windows.get(key);
      if (open) {
        open.pending = true; // trailing push when the window closes, so the last message is never missed
        return;
      }
      const state = { pending: false, except: exceptDeviceDbId };
      windows.set(key, state);
      run(userId, exceptDeviceDbId);
      const close = (): void => {
        if (state.pending) {
          state.pending = false;
          run(userId, state.except);
          setTimeout(close, coalesceMs).unref();
        } else {
          windows.delete(key);
        }
      };
      setTimeout(close, coalesceMs).unref();
    },
  };
}
