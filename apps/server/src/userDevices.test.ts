import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { listPublicDevices } from './services/devices';
import { makeClock, makeDevice } from './tests/helpers';
import { MemoryDeviceStore, MemoryUserStore } from './tests/memoryStores';
import { AppError } from './utils/errors';

describe('listPublicDevices (Phase 10)', () => {
  it('returns only the public key fields of ACTIVE devices', async () => {
    const clock = makeClock();
    const users = new MemoryUserStore();
    const devices = new MemoryDeviceStore();
    const bob = await users.create({ email: 'bob@example.com', displayName: 'Bob' });
    const d1 = await devices.create(bob.id, randomUUID(), await makeDevice('Bob1'), clock.now());
    const d2 = await devices.create(bob.id, randomUUID(), await makeDevice('Bob2'), clock.now());
    await devices.revoke(d2.id, clock.now());

    const list = await listPublicDevices({ users, devices }, bob.id);
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual({
      id: d1.id,
      deviceId: d1.deviceId,
      platform: d1.platform,
      identityKey: d1.identityKey,
      signingKey: d1.signingKey,
      identityKeySignature: d1.identityKeySignature,
    });
    expect(Object.keys(list[0]!).sort()).toEqual(
      ['deviceId', 'id', 'identityKey', 'identityKeySignature', 'platform', 'signingKey'].sort(),
    );
  });

  it('answers 404 for an unknown user and an empty list for a user without devices', async () => {
    const users = new MemoryUserStore();
    const devices = new MemoryDeviceStore();
    const carol = await users.create({ email: 'carol@example.com', displayName: 'Carol' });
    expect(await listPublicDevices({ users, devices }, carol.id)).toEqual([]);
    await expect(listPublicDevices({ users, devices }, 'f'.repeat(24))).rejects.toBeInstanceOf(AppError);
    await expect(listPublicDevices({ users, devices }, 'f'.repeat(24))).rejects.toMatchObject({ status: 404 });
  });
});
