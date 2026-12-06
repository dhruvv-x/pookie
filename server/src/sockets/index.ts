import http from 'http';
import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env';
import { Message } from '../models/Message';
import { toMsg } from '../utils/serialize';

const online = new Map<string, number>();

const sendSchema = z.object({
  to: z.string().length(24),
  ciphertext: z.string().min(1).max(2_000_000),
  nonce: z.string().min(1).max(200),
  clientId: z.string().min(1).max(100),
  type: z.enum(['text', 'image']).default('text'),
});

export function initSockets(server: http.Server) {
  const io = new Server(server, {
    cors: { origin: env.clientOrigin },
    maxHttpBufferSize: 5e6,
  });

  io.use((socket, next) => {
    try {
      const token = socket.handshake.auth?.token as string;
      const p = jwt.verify(token, env.jwtSecret) as { id: string };
      socket.data.userId = p.id;
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });

  io.on('connection', async (socket) => {
    const uid: string = socket.data.userId;
    socket.join(`user:${uid}`);

    const count = (online.get(uid) || 0) + 1;
    online.set(uid, count);
    if (count === 1) socket.broadcast.emit('presence:update', { userId: uid, online: true });
    socket.emit('presence:list', Array.from(online.keys()));

    try {
      const pending = await Message.find({ receiver: uid, status: 'sent' });
      if (pending.length) {
        await Message.updateMany({ receiver: uid, status: 'sent' }, { status: 'delivered' });
        for (const m of pending) {
          io.to(`user:${m.sender}`).emit('message:status', {
            id: String(m._id),
            clientId: m.clientId,
            status: 'delivered',
          });
        }
      }
    } catch (e) {
      console.error('pending delivery error', e);
    }

    socket.on('message:send', async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      const parsed = sendSchema.safeParse(payload);
      if (!parsed.success) return reply({ ok: false, error: 'Invalid message' });
      const d = parsed.data;
      try {
        let msg = await Message.findOne({ sender: uid, clientId: d.clientId });
        if (!msg) {
          msg = await Message.create({
            sender: uid,
            receiver: d.to,
            ciphertext: d.ciphertext,
            nonce: d.nonce,
            type: d.type,
            clientId: d.clientId,
            status: online.has(d.to) ? 'delivered' : 'sent',
          });
          io.to(`user:${d.to}`).emit('message:new', toMsg(msg));
        }
        reply({ ok: true, message: toMsg(msg) });
      } catch (e) {
        console.error('send error', e);
        reply({ ok: false, error: 'Server error' });
      }
    });

    socket.on('message:read', async (p) => {
      const other = String(p?.with || '');
      if (other.length !== 24) return;
      try {
        const res = await Message.updateMany(
          { sender: other, receiver: uid, status: { $ne: 'read' } },
          { status: 'read' }
        );
        if (res.modifiedCount > 0) io.to(`user:${other}`).emit('messages:read', { by: uid });
      } catch (e) {
        console.error('read error', e);
      }
    });

    socket.on('typing', (p) => {
      const to = String(p?.to || '');
      if (to.length !== 24) return;
      io.to(`user:${to}`).emit('typing', { from: uid, isTyping: !!p?.isTyping });
    });

    socket.on('disconnect', () => {
      const left = (online.get(uid) || 1) - 1;
      if (left <= 0) {
        online.delete(uid);
        socket.broadcast.emit('presence:update', { userId: uid, online: false });
      } else {
        online.set(uid, left);
      }
    });
  });

  return io;
}