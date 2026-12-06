import { Response } from 'express';
import { Types } from 'mongoose';
import { Media } from '../models/Media';
import { AuthRequest } from '../middleware/auth';

export async function upload(req: AuthRequest, res: Response) {
  const b64 = req.body?.data;
  if (typeof b64 !== 'string' || !b64) return res.status(400).json({ error: 'No data' });
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length || buf.length > 5_000_000) return res.status(400).json({ error: 'Bad size' });
  const m = await Media.create({ owner: req.userId, data: buf, size: buf.length });
  res.json({ id: String(m._id) });
}

export async function download(req: AuthRequest, res: Response) {
  const id = String(req.params.id);
  if (!Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Bad id' });
  const m = await Media.findById(id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  res.json({ data: m.data.toString('base64') });
}