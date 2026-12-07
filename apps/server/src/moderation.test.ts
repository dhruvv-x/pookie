import { describe, expect, it } from 'vitest';
import { blockUser, listBlockedUsers, reportUser, unblockUser } from './services/moderation';
import type { ModerationDeps } from './services/moderation';
import { makeClock } from './tests/helpers';
import { MemoryBlockStore, MemoryReportStore, MemoryUserStore } from './tests/memoryStores';
import { AppError } from './utils/errors';

async function setup() {
  const clock = makeClock();
  const users = new MemoryUserStore();
  const blocks = new MemoryBlockStore();
  const reports = new MemoryReportStore();
  const alice = await users.create({ email: 'alice@example.com', displayName: 'Alice' });
  const bob = await users.create({ email: 'bob@example.com', displayName: 'Bob' });
  const carol = await users.create({ email: 'carol@example.com', displayName: 'Carol' });
  const deps: ModerationDeps = { users, blocks, reports, now: clock.now };
  return { deps, blocks, reports, clock, alice, bob, carol };
}

describe('block (PROTOCOL.md section 21)', () => {
  it('blocks, is idempotent and is one-directional', async () => {
    const { deps, blocks, alice, bob } = await setup();
    expect(await blockUser(deps, alice.id, bob.id)).toEqual({ blocked: true });
    expect(await blockUser(deps, alice.id, bob.id)).toEqual({ blocked: true });
    expect(blocks.blocks.size).toBe(1);
    expect(blocks.blocks.has(`${alice.id}:${bob.id}`)).toBe(true);
    expect(blocks.blocks.has(`${bob.id}:${alice.id}`)).toBe(false);
  });

  it('rejects yourself (400) and unknown users (404)', async () => {
    const { deps, alice } = await setup();
    await expect(blockUser(deps, alice.id, alice.id)).rejects.toMatchObject({ status: 400 });
    await expect(blockUser(deps, alice.id, 'f'.repeat(24))).rejects.toMatchObject({ status: 404 });
    await expect(blockUser(deps, alice.id, 'f'.repeat(24))).rejects.toBeInstanceOf(AppError);
  });

  it('unblock is idempotent and works even without a block', async () => {
    const { deps, blocks, alice, bob, carol } = await setup();
    await blockUser(deps, alice.id, bob.id);
    expect(await unblockUser(deps, alice.id, bob.id)).toEqual({ blocked: false });
    expect(await unblockUser(deps, alice.id, bob.id)).toEqual({ blocked: false });
    expect(await unblockUser(deps, alice.id, carol.id)).toEqual({ blocked: false });
    expect(blocks.blocks.size).toBe(0);
  });

  it('lists only my blocks, newest first, with display names', async () => {
    const { deps, clock, alice, bob, carol } = await setup();
    await blockUser(deps, alice.id, bob.id);
    clock.advanceMs(60_000);
    await blockUser(deps, alice.id, carol.id);
    await blockUser(deps, bob.id, alice.id);
    const mine = await listBlockedUsers(deps, alice.id);
    expect(mine.map((u) => u.displayName)).toEqual(['Carol', 'Bob']);
    expect(Object.keys(mine[0]!).sort()).toEqual(['blockedAt', 'displayName', 'id']);
    expect(await listBlockedUsers(deps, carol.id)).toEqual([]);
  });
});

describe('report (PROTOCOL.md section 21)', () => {
  it('stores reason, note and only the evidence the reporter attached', async () => {
    const { deps, reports, alice, bob } = await setup();
    const res = await reportUser(deps, alice.id, bob.id, {
      reason: 'harassment',
      note: '  keeps messaging me  ',
      evidence: [{ messageId: 'm1', sentAt: '2026-01-01T10:00:00.000Z', plaintext: 'hello' }],
    });
    expect(res.id).toBeTruthy();
    expect(reports.reports).toHaveLength(1);
    expect(reports.reports[0]).toMatchObject({
      reporter: alice.id,
      reportedUser: bob.id,
      reason: 'harassment',
      note: 'keeps messaging me',
    });
    expect(reports.reports[0]!.evidence[0]!.sentAt).toBeInstanceOf(Date);
  });

  it('works with a reason only and does not block', async () => {
    const { deps, reports, blocks, alice, bob } = await setup();
    await reportUser(deps, alice.id, bob.id, { reason: 'spam' });
    expect(reports.reports[0]!.evidence).toEqual([]);
    expect(reports.reports[0]!.note).toBeUndefined();
    expect(blocks.blocks.size).toBe(0);
  });

  it('rejects bad input, yourself and unknown users', async () => {
    const { deps, reports, alice, bob } = await setup();
    await expect(reportUser(deps, alice.id, bob.id, { reason: 'nope' })).rejects.toThrow();
    await expect(reportUser(deps, alice.id, bob.id, { reason: 'spam', note: 'x'.repeat(1001) })).rejects.toThrow();
    const tooMany = Array.from({ length: 11 }, (_, i) => ({ messageId: `m${i}`, sentAt: '2026-01-01T10:00:00.000Z', plaintext: 'x' }));
    await expect(reportUser(deps, alice.id, bob.id, { reason: 'spam', evidence: tooMany })).rejects.toThrow();
    await expect(reportUser(deps, alice.id, alice.id, { reason: 'spam' })).rejects.toMatchObject({ status: 400 });
    await expect(reportUser(deps, alice.id, 'f'.repeat(24), { reason: 'spam' })).rejects.toMatchObject({ status: 404 });
    expect(reports.reports).toHaveLength(0);
  });
});
