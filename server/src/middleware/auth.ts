import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';

export interface AuthRequest extends Request {
  userId?: string;
}

export function auth(req: AuthRequest, res: Response, next: NextFunction) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'No token' });
  try {
    const p = jwt.verify(token, env.jwtSecret) as { id: string };
    req.userId = p.id;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}