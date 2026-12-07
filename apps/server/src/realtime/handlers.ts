import type { Ack } from '@pookie/shared';
import { logger } from '../config/logger';
import type { AuthContext } from '../services/authn';
import type { MessagingDeps } from '../services/messaging';
import { ackDelivered, markRead, sendDirect, sendGroup, sendTyping, syncMessages } from '../services/messaging';
import { AppError } from '../utils/errors';
import type { EventLimiter } from './limiter';

/** The few Socket.IO members we use, so handlers can be tested with a fake socket (no network). */
export interface SocketLike {
  data: Record<string, unknown>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

/** Per-minute limits. Typing and receipts are dropped silently, sends and syncs get `rate_limited`. */
export const SOCKET_LIMITS = {
  'message:sendDirect': { limit: 60, windowMs: 60_000 },
  'message:sendGroup': { limit: 60, windowMs: 60_000 },
  'sync:request': { limit: 30, windowMs: 60_000 },
  'message:delivered': { limit: 120, windowMs: 60_000 },
  'message:read': { limit: 120, windowMs: 60_000 },
  typing: { limit: 120, windowMs: 60_000 },
} as const;

type EventName = keyof typeof SOCKET_LIMITS;

function reply(ack: unknown, r: Ack): void {
  if (typeof ack === 'function') (ack as (x: Ack) => void)(r);
}

/** Wires the client->server events of ONE authenticated socket. */
export function registerHandlers(socket: SocketLike, deps: MessagingDeps, limiter: EventLimiter): void {
  const ctx = socket.data['auth'] as AuthContext | undefined;
  if (!ctx) throw new Error('socket is not authenticated');

  const handle = (event: EventName, perDevice: boolean, fn: (payload: unknown) => Promise<unknown>): void => {
    socket.on(event, (payload: unknown, ack: unknown) => {
      void (async () => {
        try {
          const rule = SOCKET_LIMITS[event];
          const who = perDevice ? ctx.deviceDbId : ctx.userId;
          if (!(await limiter.allow(`${event}:${who}`, rule.limit, rule.windowMs))) {
            throw new AppError(429, 'Too many requests', 'rate_limited');
          }
          reply(ack, { ok: true, data: await fn(payload) });
        } catch (err) {
          if (!(err instanceof AppError)) logger.error({ event, err: (err as Error).message }, 'socket handler failed');
          reply(ack, { ok: false, error: err instanceof AppError ? err.code : 'internal' });
        }
      })();
    });
  };

  handle('message:sendDirect', false, (p) => sendDirect(deps, ctx, p));
  handle('message:sendGroup', false, (p) => sendGroup(deps, ctx, p));
  handle('sync:request', true, (p) => syncMessages(deps, ctx, p));
  handle('message:delivered', false, (p) => ackDelivered(deps, ctx, p));
  handle('message:read', false, (p) => markRead(deps, ctx, p));
  handle('typing', false, (p) => sendTyping(deps, ctx, p));
}
