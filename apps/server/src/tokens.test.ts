import * as jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { createTokenService } from './services/tokens';

const secret = 'x'.repeat(40);
const svc = createTokenService({ secret, accessTtlSeconds: 900, refreshTtlDays: 30 });
const claimsBase = { subject: 'user1', issuer: 'pookie', audience: 'pookie-api' } as const;

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
};

describe('access tokens', () => {
  it('round-trips user id and device id', () => {
    const token = svc.signAccessToken('user1', 'device1');
    expect(svc.verifyAccessToken(token)).toEqual({ userId: 'user1', deviceDbId: 'device1' });
  });

  it('uses HS256 and a 15 minute lifetime', () => {
    const decoded = jwt.decode(svc.signAccessToken('user1', 'device1'), { complete: true });
    expect(decoded?.header.alg).toBe('HS256');
    const p = decoded?.payload as jwt.JwtPayload;
    expect((p.exp ?? 0) - (p.iat ?? 0)).toBe(900);
    expect(p.sub).toBe('user1');
    expect(p['did']).toBe('device1');
  });

  it('rejects a token signed with the wrong secret', () => {
    const forged = jwt.sign({ did: 'd' }, 'y'.repeat(40), { algorithm: 'HS256', ...claimsBase });
    expect(codeOf(() => svc.verifyAccessToken(forged))).toBe('invalid_token');
  });

  it('rejects other algorithms (algorithm is pinned)', () => {
    const hs512 = jwt.sign({ did: 'd' }, secret, { algorithm: 'HS512', ...claimsBase });
    expect(codeOf(() => svc.verifyAccessToken(hs512))).toBe('invalid_token');
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub: 'user1', did: 'd', iss: 'pookie', aud: 'pookie-api' }),
    ).toString('base64url')}.`;
    expect(codeOf(() => svc.verifyAccessToken(none))).toBe('invalid_token');
  });

  it('reports expiry separately so the client knows to refresh', () => {
    const expired = jwt.sign({ did: 'd' }, secret, { algorithm: 'HS256', expiresIn: -10, ...claimsBase });
    expect(codeOf(() => svc.verifyAccessToken(expired))).toBe('token_expired');
  });

  it('rejects tokens for another audience or without a device claim', () => {
    const wrongAud = jwt.sign({ did: 'd' }, secret, { algorithm: 'HS256', ...claimsBase, audience: 'other' });
    expect(codeOf(() => svc.verifyAccessToken(wrongAud))).toBe('invalid_token');
    const noDid = jwt.sign({}, secret, { algorithm: 'HS256', ...claimsBase });
    expect(codeOf(() => svc.verifyAccessToken(noDid))).toBe('invalid_token');
  });
});

describe('refresh tokens', () => {
  it('are 256-bit random and stored only as a SHA-256 hash', () => {
    const a = svc.generateRefreshToken();
    const b = svc.generateRefreshToken();
    expect(Buffer.from(a.token, 'base64url')).toHaveLength(32);
    expect(a.token).not.toBe(b.token);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).not.toBe(a.token);
    expect(svc.hashRefreshToken(a.token)).toBe(a.hash);
  });
});
