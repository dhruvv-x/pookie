import { createHash, randomBytes } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import { AppError } from '../utils/errors';

const ISSUER = 'pookie';
const AUDIENCE = 'pookie-api';

export interface AccessClaims {
  userId: string;
  /** server-side device id (Mongo _id as hex) */
  deviceDbId: string;
}

export interface TokenService {
  readonly accessTtlSeconds: number;
  readonly refreshTtlMs: number;
  signAccessToken(userId: string, deviceDbId: string): string;
  /** Throws AppError 401 (`token_expired` or `invalid_token`). */
  verifyAccessToken(token: string): AccessClaims;
  generateRefreshToken(): { token: string; hash: string };
  hashRefreshToken(token: string): string;
}

export interface TokenConfig {
  secret: string;
  accessTtlSeconds: number;
  refreshTtlDays: number;
}

export function createTokenService(cfg: TokenConfig): TokenService {
  const hashRefreshToken = (token: string): string => createHash('sha256').update(token).digest('hex');

  return {
    accessTtlSeconds: cfg.accessTtlSeconds,
    refreshTtlMs: cfg.refreshTtlDays * 24 * 60 * 60 * 1000,

    signAccessToken(userId, deviceDbId) {
      return jwt.sign({ did: deviceDbId }, cfg.secret, {
        algorithm: 'HS256',
        expiresIn: cfg.accessTtlSeconds,
        subject: userId,
        issuer: ISSUER,
        audience: AUDIENCE,
      });
    },

    verifyAccessToken(token) {
      let decoded: string | jwt.JwtPayload;
      try {
        // Algorithm is pinned: "none" and HS512/RS256 tokens are rejected.
        decoded = jwt.verify(token, cfg.secret, {
          algorithms: ['HS256'],
          issuer: ISSUER,
          audience: AUDIENCE,
        });
      } catch (err) {
        if (err instanceof jwt.TokenExpiredError) {
          throw new AppError(401, 'Access token expired', 'token_expired');
        }
        throw new AppError(401, 'Invalid token', 'invalid_token');
      }
      if (typeof decoded === 'string') throw new AppError(401, 'Invalid token', 'invalid_token');
      const sub = decoded.sub;
      const did: unknown = decoded['did'];
      if (typeof sub !== 'string' || typeof did !== 'string') {
        throw new AppError(401, 'Invalid token', 'invalid_token');
      }
      return { userId: sub, deviceDbId: did };
    },

    generateRefreshToken() {
      const token = randomBytes(32).toString('base64url'); // 256 bits
      return { token, hash: hashRefreshToken(token) };
    },

    hashRefreshToken,
  };
}
