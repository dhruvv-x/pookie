import { describe, expect, it } from 'vitest';
import { canAccessMedia, planMediaUpload } from './services/mediaAccess';
import { MemoryGroupStore, MemoryUserStore } from './tests/memoryStores';
import { AppError } from './utils/errors';

async function setup() {
  const users = new MemoryUserStore();
  const groups = new MemoryGroupStore();
  const alice = await users.create({ email: 'alice@example.com', displayName: 'Alice' });
  const bob = await users.create({ email: 'bob@example.com', displayName: 'Bob' });
  const carol = await users.create({ email: 'carol@example.com', displayName: 'Carol' });
  const dave = await users.create({ email: 'dave@example.com', displayName: 'Dave' });
  const { group } = await groups.create(alice.id, [bob.id, carol.id], new Date('2026-12-01T00:00:00Z'));
  return { users, groups, alice, bob, carol, dave, group };
}

async function statusOf(p: Promise<unknown>): Promise<number | 'ok'> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof AppError) return e.status;
    throw e;
  }
}

describe('planMediaUpload', () => {
  it('direct upload: uploader + peer', async () => {
    const t = await setup();
    const plan = await planMediaUpload({ userId: t.alice.id, peerId: t.bob.id, groups: t.groups, users: t.users });
    expect(plan).toEqual({ allowedUsers: [t.alice.id, t.bob.id] });
  });

  it('direct upload to self: only the uploader', async () => {
    const t = await setup();
    const plan = await planMediaUpload({ userId: t.alice.id, peerId: t.alice.id, groups: t.groups, users: t.users });
    expect(plan.allowedUsers).toEqual([t.alice.id]);
  });

  it('direct upload to an unknown user is 404', async () => {
    const t = await setup();
    expect(await statusOf(planMediaUpload({ userId: t.alice.id, peerId: 'f'.repeat(24), groups: t.groups, users: t.users }))).toBe(404);
  });

  it('group upload by an active member: uploader + group id', async () => {
    const t = await setup();
    const plan = await planMediaUpload({ userId: t.bob.id, groupId: t.group.id, groups: t.groups, users: t.users });
    expect(plan).toEqual({ allowedUsers: [t.bob.id], group: t.group.id });
  });

  it('group upload by a non-member is 404 (no probing of group ids)', async () => {
    const t = await setup();
    expect(await statusOf(planMediaUpload({ userId: t.dave.id, groupId: t.group.id, groups: t.groups, users: t.users }))).toBe(404);
  });

  it('group upload by a removed member is 404', async () => {
    const t = await setup();
    await t.groups.removeMemberAndBumpEpoch(t.group.id, t.carol.id, null, new Date('2026-12-02T00:00:00Z'));
    expect(await statusOf(planMediaUpload({ userId: t.carol.id, groupId: t.group.id, groups: t.groups, users: t.users }))).toBe(404);
  });

  it('needs exactly one target', async () => {
    const t = await setup();
    expect(await statusOf(planMediaUpload({ userId: t.alice.id, groups: t.groups, users: t.users }))).toBe(400);
    expect(
      await statusOf(planMediaUpload({ userId: t.alice.id, peerId: t.bob.id, groupId: t.group.id, groups: t.groups, users: t.users })),
    ).toBe(400);
  });
});

describe('canAccessMedia', () => {
  it('direct media: only the uploader and the peer', async () => {
    const t = await setup();
    const doc = { allowedUsers: [t.alice.id, t.bob.id] };
    expect(await canAccessMedia(doc, t.alice.id, t.groups)).toBe(true);
    expect(await canAccessMedia(doc, t.bob.id, t.groups)).toBe(true);
    expect(await canAccessMedia(doc, t.carol.id, t.groups)).toBe(false);
  });

  it('group media: every current member can download, outsiders cannot', async () => {
    const t = await setup();
    const doc = { allowedUsers: [t.alice.id], group: t.group.id };
    expect(await canAccessMedia(doc, t.alice.id, t.groups)).toBe(true);
    expect(await canAccessMedia(doc, t.bob.id, t.groups)).toBe(true);
    expect(await canAccessMedia(doc, t.carol.id, t.groups)).toBe(true);
    expect(await canAccessMedia(doc, t.dave.id, t.groups)).toBe(false);
  });

  it('group media: a removed member loses access at once', async () => {
    const t = await setup();
    const doc = { allowedUsers: [t.alice.id], group: t.group.id };
    expect(await canAccessMedia(doc, t.carol.id, t.groups)).toBe(true);
    await t.groups.removeMemberAndBumpEpoch(t.group.id, t.carol.id, null, new Date('2026-12-02T00:00:00Z'));
    expect(await canAccessMedia(doc, t.carol.id, t.groups)).toBe(false);
  });

  it('group media: a member added later can fetch the ciphertext (the key is what they lack)', async () => {
    const t = await setup();
    const doc = { allowedUsers: [t.alice.id], group: t.group.id };
    expect(await canAccessMedia(doc, t.dave.id, t.groups)).toBe(false);
    await t.groups.addMembers(t.group.id, t.alice.id, [t.dave.id], new Date('2026-12-03T00:00:00Z'));
    expect(await canAccessMedia(doc, t.dave.id, t.groups)).toBe(true);
  });
});
