import { User } from '../models/User';
import { Conversation } from '../models/Conversation';
import type http from 'node:http';
import { createAdapter } from '@socket.io/redis-adapter';
import type { ClientToServerEvents, ServerToClientEvents } from '@pookie/shared';
import { Server } from 'socket.io';
import { getEnv } from '../config/env';
import { logger } from '../config/logger';
import { getRedis } from '../config/redis';
import type { AuthnDeps } from '../services/authn';
import type { MessagingDeps } from '../services/messaging';
import { registerHandlers } from './handlers';
import type { SocketLike } from './handlers';
import type { EventLimiter } from './limiter';
import type { Notifier } from './notifier';
import { makeSocketAuth } from './socketAuth';
import { onSessionRevoked } from './sessionEvents';

export interface RealtimeDeps {
  authn: AuthnDeps;
  messaging: Omit<MessagingDeps, 'notifier'>;
  limiter: EventLimiter;
}

export const userRoom = (userId: string): string => `user:${userId}`;
export const deviceRoom = (deviceDbId: string): string => `device:${deviceDbId}`;

/** The notifier that talks to the connected sockets. Also used by the scheduled-message worker. */
export function createIoNotifier(io: Server<ClientToServerEvents, ServerToClientEvents>): Notifier {
  return {
    newMessage(userId, message, exceptDeviceDbId) {
      const target = io.to(userRoom(userId));
      (exceptDeviceDbId ? target.except(deviceRoom(exceptDeviceDbId)) : target).emit('message:new', message);
    },
    status(userId, p) {
      io.to(userRoom(userId)).emit('message:status', p);
    },
    typing(userId, p) {
      io.to(userRoom(userId)).emit('typing', p);
    },
    groupChanged(userId, p) {
      io.to(userRoom(userId)).emit('group:changed', p);
    },
    scheduleChanged(userId, p) {
      io.to(userRoom(userId)).emit('schedule:update', p);
    },
    sessionRevoked(deviceDbId, reason) {
      const room = deviceRoom(deviceDbId);
      io.to(room).emit('session:revoked', { reason });
      // give the packet a moment to flush, then close every socket of that device (on all instances)
      setTimeout(() => io.in(room).disconnectSockets(true), 250).unref();
    },
  };
}

/**
 * Socket.IO on the same HTTP server (+ Redis adapter so several instances share rooms).
 * Every socket joins `user:<id>` and `device:<dbId>`. Returns the server (for shutdown).
 */
export function initSockets(httpServer: http.Server, deps: RealtimeDeps): Server<ClientToServerEvents, ServerToClientEvents> {
  const env = getEnv();
  const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
    cors: { origin: env.CORS_ORIGINS },
    // Ciphertext is capped at ~3.5 MB per message (services/messaging.ts); anything bigger is dropped by the transport.
    maxHttpBufferSize: 4_000_000,
    transports: ['websocket', 'polling'],
  });

  const pub = getRedis().duplicate();
  const sub = pub.duplicate();
  io.adapter(createAdapter(pub, sub));

  const notifier = createIoNotifier(io);

  onSessionRevoked((e) => notifier.sessionRevoked(e.deviceDbId, e.reason ?? 'logout'));

  const messaging: MessagingDeps = { ...deps.messaging, notifier };

  io.use(makeSocketAuth(deps.authn));
  io.on('connection', (socket) => {
    const auth = socket.data['auth'] as { userId: string; deviceDbId: string } | undefined;
    if (!auth) {
      socket.disconnect(true);
      return;
    }
    void socket.join([userRoom(auth.userId), deviceRoom(auth.deviceDbId)]);
    registerHandlers(socket as unknown as SocketLike, messaging, deps.limiter);
    
    void (async () => {
      try {
        const u = await User.findByIdAndUpdate(auth.userId, { $set: { lastSeenAt: new Date() } }, { new: true }).lean();
        if (u && u.privacy && u.privacy.lastSeen !== 'nobody') {
          const convs = await Conversation.find({ owner: auth.userId, kind: 'direct' }).lean();
          for (const c of convs) {
            const peerId = c.conversationId.split(':').find((id) => id !== auth.userId);
            if (peerId) io.to(userRoom(peerId)).emit('presence:update', { userId: auth.userId, online: true });
          }
        }
      } catch {
        // presence is best effort: a failed broadcast must never break the connection
      }
    })();
    socket.on('disconnect', () => {
      void (async () => {
        try {
          const sockets = await io.in(userRoom(auth.userId)).fetchSockets();
          if (sockets.length === 0) {
            const now = new Date();
            const u = await User.findByIdAndUpdate(auth.userId, { $set: { lastSeenAt: now } }, { new: true }).lean();
            if (u && u.privacy && u.privacy.lastSeen !== 'nobody') {
              const convs = await Conversation.find({ owner: auth.userId, kind: 'direct' }).lean();
            for (const c of convs) {
              const peerId = c.conversationId.split(':').find((id) => id !== auth.userId);
              if (peerId) io.to(userRoom(peerId)).emit('presence:update', { userId: auth.userId, online: false, lastSeen: now.toISOString() });
            }
            }
          }
        } catch {
          // presence is best effort: a failed broadcast must never break the disconnect
        }
      })();
    });
    logger.debug({ device: auth.deviceDbId }, 'socket connected');
  });

  return io;
}
