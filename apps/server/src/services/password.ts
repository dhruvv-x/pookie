import bcrypt from 'bcryptjs';

export const BCRYPT_COST = 12;

export function hashPassword(password: string, cost: number = BCRYPT_COST): Promise<string> {
  return bcrypt.hash(password, cost);
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

const dummyHashes = new Map<number, Promise<string>>();

/**
 * A real bcrypt hash of a throw-away password. Login compares against it when the email is unknown
 * (or the account has no password) so the response time does not reveal whether the account exists.
 */
export function getDummyHash(cost: number = BCRYPT_COST): Promise<string> {
  let p = dummyHashes.get(cost);
  if (!p) {
    p = bcrypt.hash('pookie-dummy-password-not-a-real-account', cost);
    dummyHashes.set(cost, p);
  }
  return p;
}
