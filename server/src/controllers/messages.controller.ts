import { Response } from 'express';
import { Types } from 'mongoose';
import { Message } from '../models/Message';
import { User } from '../models/User';
import { AuthRequest } from '../middleware/auth';
import { toMsg } from '../utils/serialize';

export async function history(req: AuthRequest, res: Response) {
  const other = String(req.params.userId);
  if (!Types.ObjectId.isValid(other)) return res.status(400).json({ error: 'Bad user id' });
  const me = req.userId as string;
  const limit = Math.min(Number(req.query.limit) || 30, 100);

  const filter: any = {
    $or: [
      { sender: me, receiver: other },
      { sender: other, receiver: me },
    ],
  };
  if (req.query.before) filter.createdAt = { $lt: new Date(String(req.query.before)) };

  const msgs = await Message.find(filter).sort({ createdAt: -1 }).limit(limit);
  res.json({ messages: msgs.map(toMsg) });
}

export async function conversations(req: AuthRequest, res: Response) {
  const me = new Types.ObjectId(req.userId);
  const rows = await Message.aggregate([
    { $match: { $or: [{ sender: me }, { receiver: me }] } },
    { $sort: { createdAt: -1 } },
    {
      $group: {
        _id: { $cond: [{ $eq: ['$sender', me] }, '$receiver', '$sender'] },
        last: { $first: '$$ROOT' },
        unread: {
          $sum: {
            $cond: [{ $and: [{ $eq: ['$receiver', me] }, { $ne: ['$status', 'read'] }] }, 1, 0],
          },
        },
      },
    },
    { $sort: { 'last.createdAt': -1 } },
    { $limit: 100 },
  ]);

  const users = await User.find({ _id: { $in: rows.map((r) => r._id) } }).select('name email publicKey');
  const map = new Map(users.map((u) => [String(u._id), u]));

  const list = rows
    .map((r) => {
      const u = map.get(String(r._id));
      if (!u) return null;
      return {
        user: { id: String(u._id), name: u.name, email: u.email, publicKey: u.publicKey },
        lastMessage: toMsg(r.last),
        unread: r.unread,
      };
    })
    .filter(Boolean);

  res.json({ conversations: list });
}