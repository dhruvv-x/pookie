import { describe, expect, it } from 'vitest';
import {
  canAddMembers,
  canChangeRole,
  canRemoveMember,
  canSetGroupInfo,
  canSetGroupTimer,
  canTransferOwnership,
  createGroupSchema,
  groupAdString,
  groupInfoPayloadSchema,
  groupMessageSignedString,
  groupSignalSchema,
  nextOwnerOnLeave,
  skdPayloadSchema,
  skdSignedString,
} from './groups';
import { payloadSchema } from './payload';

const gid = '507f1f77bcf86cd799439011';
const key32 = Buffer.alloc(32, 7).toString('base64');
const sig64 = Buffer.alloc(64, 9).toString('base64');
const skd = { v: 1, type: 'skd', groupId: gid, epoch: 0, chainIndex: 0, chainKey: key32, signature: sig64 };

describe('group signal schemas', () => {
  it('accepts a valid skd and groupinfo', () => {
    expect(skdPayloadSchema.safeParse(skd).success).toBe(true);
    const info = { v: 1, type: 'groupinfo', groupId: gid, name: ' Friends ', version: 3 };
    const parsed = groupInfoPayloadSchema.parse(info);
    expect(parsed.name).toBe('Friends');
    expect(groupSignalSchema.safeParse(info).success).toBe(true);
  });

  it('rejects a chain key of the wrong size, a negative epoch and an empty name', () => {
    expect(skdPayloadSchema.safeParse({ ...skd, chainKey: Buffer.alloc(16).toString('base64') }).success).toBe(false);
    expect(skdPayloadSchema.safeParse({ ...skd, epoch: -1 }).success).toBe(false);
    expect(groupInfoPayloadSchema.safeParse({ v: 1, type: 'groupinfo', groupId: gid, name: '  ', version: 0 }).success).toBe(false);
  });

  it('skd and groupinfo are NOT valid inside a group message payload', () => {
    expect(payloadSchema.safeParse(skd).success).toBe(false);
    expect(payloadSchema.safeParse({ v: 1, type: 'groupinfo', groupId: gid, name: 'x', version: 1 }).success).toBe(false);
  });

  it('create group needs at least one other member and a valid id list', () => {
    expect(createGroupSchema.safeParse({ memberIds: [gid] }).success).toBe(true);
    expect(createGroupSchema.safeParse({ memberIds: [] }).success).toBe(false);
    expect(createGroupSchema.safeParse({ memberIds: ['nope'] }).success).toBe(false);
  });
});

describe('canonical strings', () => {
  const ref = { groupId: gid, epoch: 2, index: 5, senderDeviceId: '123e4567-e89b-42d3-a456-426614174000' };

  it('are deterministic and domain separated', () => {
    const a = groupMessageSignedString({ ...ref, nonce: 'AAAA', ciphertext: 'BBBB' });
    expect(a).toBe(groupMessageSignedString({ ...ref, nonce: 'AAAA', ciphertext: 'BBBB' }));
    expect(a.startsWith('pookie-v1-gmsg\n')).toBe(true);
    expect(groupAdString({ ...ref, clientId: 'client-0001' }).startsWith('pookie-v1-gad\n')).toBe(true);
    expect(skdSignedString({ groupId: gid, epoch: 2, chainIndex: 5, senderDeviceId: ref.senderDeviceId, chainKey: key32 }).startsWith('pookie-v1-skd\n')).toBe(true);
  });

  it('change when ANY field changes (epoch, index, device, nonce, ciphertext)', () => {
    const base = groupMessageSignedString({ ...ref, nonce: 'AAAA', ciphertext: 'BBBB' });
    expect(groupMessageSignedString({ ...ref, epoch: 3, nonce: 'AAAA', ciphertext: 'BBBB' })).not.toBe(base);
    expect(groupMessageSignedString({ ...ref, index: 6, nonce: 'AAAA', ciphertext: 'BBBB' })).not.toBe(base);
    expect(groupMessageSignedString({ ...ref, senderDeviceId: 'other', nonce: 'AAAA', ciphertext: 'BBBB' })).not.toBe(base);
    expect(groupMessageSignedString({ ...ref, nonce: 'AAAB', ciphertext: 'BBBB' })).not.toBe(base);
    expect(groupMessageSignedString({ ...ref, nonce: 'AAAA', ciphertext: 'BBBC' })).not.toBe(base);
  });

  it('cannot be confused between fields (no field contains a newline)', () => {
    const a = groupMessageSignedString({ ...ref, nonce: 'AAAA', ciphertext: 'BBBB' });
    const b = groupMessageSignedString({ ...ref, nonce: 'AAAAB', ciphertext: 'BBB' });
    expect(a).not.toBe(b);
  });
});

describe('role rules', () => {
  it('only owner and admin add members, set info and set the timer', () => {
    for (const fn of [canAddMembers, canSetGroupInfo, canSetGroupTimer]) {
      expect(fn('owner')).toBe(true);
      expect(fn('admin')).toBe(true);
      expect(fn('member')).toBe(false);
    }
  });

  it('removal matrix', () => {
    expect(canRemoveMember('owner', 'admin')).toBe(true);
    expect(canRemoveMember('owner', 'member')).toBe(true);
    expect(canRemoveMember('owner', 'owner')).toBe(false);
    expect(canRemoveMember('admin', 'member')).toBe(true);
    expect(canRemoveMember('admin', 'admin')).toBe(false);
    expect(canRemoveMember('admin', 'owner')).toBe(false);
    expect(canRemoveMember('member', 'member')).toBe(false);
  });

  it('only the owner changes roles, never to or from owner', () => {
    expect(canChangeRole('owner', 'member', 'admin')).toBe(true);
    expect(canChangeRole('owner', 'admin', 'member')).toBe(true);
    expect(canChangeRole('owner', 'member', 'owner')).toBe(false);
    expect(canChangeRole('owner', 'owner', 'member')).toBe(false);
    expect(canChangeRole('admin', 'member', 'admin')).toBe(false);
    expect(canChangeRole('owner', 'admin', 'admin')).toBe(false);
    expect(canTransferOwnership('owner', 'admin')).toBe(true);
    expect(canTransferOwnership('admin', 'member')).toBe(false);
  });

  it('picks the next owner: longest-serving admin first, then longest-serving member', () => {
    expect(
      nextOwnerOnLeave([
        { userId: 'm1', role: 'member', joinedAt: '2026-01-01T00:00:00Z' },
        { userId: 'a2', role: 'admin', joinedAt: '2026-03-01T00:00:00Z' },
        { userId: 'a1', role: 'admin', joinedAt: '2026-02-01T00:00:00Z' },
      ]),
    ).toBe('a1');
    expect(
      nextOwnerOnLeave([
        { userId: 'm2', role: 'member', joinedAt: '2026-05-01T00:00:00Z' },
        { userId: 'm1', role: 'member', joinedAt: '2026-04-01T00:00:00Z' },
      ]),
    ).toBe('m1');
    expect(nextOwnerOnLeave([])).toBeNull();
  });
});
