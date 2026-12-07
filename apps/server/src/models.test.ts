import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { Conversation, Device, Group, Media, Message, RefreshToken, ScheduledMessage, User } from './models';

const oid = () => new Types.ObjectId();
const b64 = (n: number) => Buffer.alloc(n, 7).toString('base64');
const envelope = { deviceId: 'dev-1', ephemeralPublicKey: b64(32), nonce: b64(24), ciphertext: 'AAAA' };

const baseMessage = () => ({
  owner: oid(),
  seq: 1,
  messageId: 'm-1',
  sender: oid(),
  senderDevice: 'dev-0',
  conversationId: 'd:a:b',
  kind: 'direct',
  class: 'text',
  clientId: 'client-1',
  envelopes: [envelope],
});

describe('Message model', () => {
  it('accepts a valid direct message', () => {
    expect(new Message(baseMessage()).validateSync()).toBeUndefined();
  });

  it('rejects a direct message without envelopes (pre-validate hook)', async () => {
    const m = new Message({ ...baseMessage(), envelopes: [] });
    await expect(m.validate()).rejects.toThrow(/requires envelopes/);
  });

  it('rejects a group message without payload', async () => {
    const m = new Message({ ...baseMessage(), kind: 'group', envelopes: undefined });
    await expect(m.validate()).rejects.toThrow(/groupPayload/);
  });

  it('rejects unknown classes (server must not learn real content types)', () => {
    const err = new Message({ ...baseMessage(), class: 'image' }).validateSync();
    expect(err?.errors.class).toBeDefined();
  });

  it('declares the sync + idempotency indexes', () => {
    const idx = Message.schema.indexes();
    const has = (keys: Record<string, number>, unique?: boolean) =>
      idx.some(([k, o]) => JSON.stringify(k) === JSON.stringify(keys) && (!unique || o?.unique));
    expect(has({ owner: 1, seq: 1 }, true)).toBe(true);
    expect(has({ owner: 1, sender: 1, clientId: 1 }, true)).toBe(true);
    expect(idx.some(([k, o]) => 'expiresAt' in k && o?.expireAfterSeconds === 0)).toBe(true);
  });
});

describe('other models', () => {
  it('Device requires key material', () => {
    const err = new Device({ user: oid(), deviceId: 'x', name: 'Pixel', platform: 'android' }).validateSync();
    expect(err?.errors.identityKey).toBeDefined();
    expect(err?.errors.signingKey).toBeDefined();
  });

  it('Device only allows android/ios', () => {
    const err = new Device({ user: oid(), deviceId: 'x', name: 'n', platform: 'web', identityKey: 'a', signingKey: 'b', identityKeySignature: 'c' }).validateSync();
    expect(err?.errors.platform).toBeDefined();
  });

  it('RefreshToken stores a hash and has a TTL index', () => {
    expect(RefreshToken.schema.path('tokenHash')).toBeDefined();
    expect(RefreshToken.schema.indexes().some(([k, o]) => 'expiresAt' in k && o?.expireAfterSeconds === 0)).toBe(true);
  });

  it('Conversation only allows supported disappearing timers', () => {
    const base = { owner: oid(), conversationId: 'd:a:b', kind: 'direct' };
    expect(new Conversation({ ...base, disappearingSeconds: 86400 }).validateSync()).toBeUndefined();
    expect(new Conversation({ ...base, disappearingSeconds: 5 }).validateSync()?.errors.disappearingSeconds).toBeDefined();
  });

  it('Media caps size and has no inline data field', () => {
    expect(Media.schema.path('data')).toBeUndefined();
    const err = new Media({ owner: oid(), objectKey: 'k', size: 10 ** 12 }).validateSync();
    expect(err?.errors.size).toBeDefined();
  });

  it('Group stays blind (no name field) and starts at senderKeyEpoch 0', () => {
    const g = new Group({ createdBy: oid() });
    expect(g.validateSync()).toBeUndefined();
    expect(g.senderKeyEpoch).toBe(0);
    expect((g as unknown as Record<string, unknown>)['name']).toBeUndefined();
  });

  it('ScheduledMessage defaults to pending', () => {
    const s = new ScheduledMessage({
      owner: oid(), senderDevice: 'd', clientId: 'c', kind: 'direct', to: oid(),
      class: 'text', envelopes: [envelope], scheduledFor: new Date(),
    });
    expect(s.status).toBe('pending');
    expect(s.validateSync()).toBeUndefined();
  });
});

describe('User model (email + password + Google)', () => {
  it('requires an email and nothing phone-related', () => {
    expect(new User({ displayName: 'x' }).validateSync()?.errors.email).toBeDefined();
    expect(User.schema.path('phoneHash')).toBeUndefined();
    expect(User.schema.path('firebaseUid')).toBeUndefined();
  });

  it('stores email trimmed and lowercase', () => {
    expect(new User({ email: '  Dhruv@Example.COM ' }).email).toBe('dhruv@example.com');
  });

  it('allows Google-only users (no passwordHash) and password users (no googleSub)', () => {
    expect(new User({ email: 'a@b.co', googleSub: 'sub-1' }).validateSync()).toBeUndefined();
    expect(new User({ email: 'a@b.co', passwordHash: '$2a$12$x' }).validateSync()).toBeUndefined();
  });

  it('never loads passwordHash unless asked (select: false)', () => {
    expect(User.schema.path('passwordHash').options.select).toBe(false);
  });

  it('has a unique email index and a unique SPARSE googleSub index', () => {
    const idx = User.schema.indexes();
    expect(idx.some(([k, o]) => JSON.stringify(k) === '{"email":1}' && o?.unique)).toBe(true);
    expect(idx.some(([k, o]) => JSON.stringify(k) === '{"googleSub":1}' && o?.unique && o?.sparse)).toBe(true);
  });
});
