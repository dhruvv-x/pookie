import { describe, expect, it } from 'vitest';
import { BCRYPT_COST, getDummyHash, hashPassword, verifyPassword } from './services/password';

describe('password hashing', () => {
  it('uses bcrypt with cost 12 by default and never stores plaintext', async () => {
    expect(BCRYPT_COST).toBe(12);
    const hash = await hashPassword('correct horse battery');
    expect(hash.startsWith('$2a$12$') || hash.startsWith('$2b$12$')).toBe(true);
    expect(hash).not.toContain('correct horse');
  });

  it('verifies the right password and rejects the wrong one', async () => {
    const hash = await hashPassword('correct horse battery', 4);
    expect(await verifyPassword('correct horse battery', hash)).toBe(true);
    expect(await verifyPassword('wrong horse battery', hash)).toBe(false);
  });

  it('salts: same password gives different hashes', async () => {
    const a = await hashPassword('same-password-1', 4);
    const b = await hashPassword('same-password-1', 4);
    expect(a).not.toBe(b);
  });

  it('dummy hash is a real, cached bcrypt hash that matches nothing realistic', async () => {
    const d1 = await getDummyHash(4);
    const d2 = await getDummyHash(4);
    expect(d1).toBe(d2);
    expect(await verifyPassword('anything-a-user-types', d1)).toBe(false);
  });
});
