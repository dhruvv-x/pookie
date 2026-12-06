import { Response } from 'express';
import { User } from '../models/User';
import { AuthRequest } from '../middleware/auth';

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function listUsers(req: AuthRequest, res: Response) {
  const q = String(req.query.q || '').trim();
  const filter: any = { _id: { $ne: req.userId } };
  if (q) {
    const rx = new RegExp(esc(q), 'i');
    filter.$or = [{ name: rx }, { email: rx }];
  }
  const users = await User.find(filter).select('name email publicKey').limit(30);
  res.json({
    users: users.map((u) => ({
      id: String(u._id),
      name: u.name,
      email: u.email,
      publicKey: u.publicKey,
    })),
  });
}

export async function getUser(req: AuthRequest, res: Response) {
  const u = await User.findById(req.params.id).select('name email publicKey');
  if (!u) return res.status(404).json({ error: 'User not found' });
  res.json({ user: { id: String(u._id), name: u.name, email: u.email, publicKey: u.publicKey } });
}