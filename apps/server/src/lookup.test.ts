import { describe, expect, it } from 'vitest';
import { lookupQuerySchema } from '@pookie/shared';
import { MemoryUserStore } from './tests/memoryStores';

describe('contact lookup is exact-match only', () => {
  it('normalises the query email', () => {
    expect(lookupQuerySchema.parse({ email: '  Friend@Example.com ' }).email).toBe('friend@example.com');
  });

  it('rejects partial addresses and regex-like input', () => {
    expect(lookupQuerySchema.safeParse({ email: 'friend' }).success).toBe(false);
    expect(lookupQuerySchema.safeParse({ email: 'fri@' }).success).toBe(false);
    expect(lookupQuerySchema.safeParse({ email: '.*@example.com' }).success).toBe(false);
    expect(lookupQuerySchema.safeParse({}).success).toBe(false);
  });

  it('a store lookup finds only the identical address, never a prefix', async () => {
    const users = new MemoryUserStore();
    await users.create({ email: 'friend@example.com', displayName: 'F' });
    expect(await users.findByEmail('friend@example.com')).not.toBeNull();
    expect(await users.findByEmail('friend@example.co')).toBeNull();
    expect(await users.findByEmail('frien@example.com')).toBeNull();
  });
});
