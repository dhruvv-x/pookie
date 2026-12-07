import { LIMITS } from '@pookie/shared';
import type { LookupDevice, RegisterDevice } from '@pookie/shared';
import { AppError } from '../utils/errors';
import type { DeviceFields, DeviceRecord, DeviceStore, RefreshStore, UserStore } from '../stores/types';
import { verifyDeviceKeySignature } from './deviceKeys';

export interface DeviceDeps {
  devices: DeviceStore;
  refresh: RefreshStore;
  now?: () => Date;
}

/** Rejects a device whose identity key is not vouched for by its own signing key. */
export async function assertValidDeviceKeys(
  d: Pick<RegisterDevice, 'identityKey' | 'signingKey' | 'identityKeySignature'>,
): Promise<void> {
  const ok = await verifyDeviceKeySignature(d);
  if (!ok) throw new AppError(400, 'Invalid device keys', 'invalid_device_keys');
}

function fieldsOf(d: RegisterDevice): DeviceFields {
  const fields: DeviceFields = {
    name: d.name,
    platform: d.platform,
    identityKey: d.identityKey,
    signingKey: d.signingKey,
    identityKeySignature: d.identityKeySignature,
  };
  if (d.fcmToken) fields.fcmToken = d.fcmToken;
  return fields;
}

/**
 * Called AFTER the user's credentials were verified.
 *  - new device: enforced limit of LIMITS.maxDevicesPerUser active devices;
 *  - same user logging in again on a known device uuid: keys are refreshed, old refresh tokens die;
 *  - a uuid that belongs to a DIFFERENT user is refused (client generates a new uuid and retries).
 */
export async function attachDevice(deps: DeviceDeps, userId: string, input: RegisterDevice): Promise<DeviceRecord> {
  await assertValidDeviceKeys(input);
  const now = deps.now ? deps.now() : new Date();
  const existing = await deps.devices.findByDeviceUuid(input.deviceId);

  if (existing && existing.userId !== userId) {
    throw new AppError(409, 'Device id already in use', 'device_id_conflict');
  }

  if (existing) {
    if (existing.revokedAt) await assertRoomForDevice(deps, userId);
    const updated = await deps.devices.reactivate(existing.id, fieldsOf(input), now);
    await deps.refresh.revokeDevice(existing.id, now);
    return updated;
  }

  await assertRoomForDevice(deps, userId);
  return deps.devices.create(userId, input.deviceId, fieldsOf(input), now);
}

async function assertRoomForDevice(deps: DeviceDeps, userId: string): Promise<void> {
  const active = await deps.devices.countActive(userId);
  if (active >= LIMITS.maxDevicesPerUser) {
    throw new AppError(
      403,
      `Device limit reached (max ${LIMITS.maxDevicesPerUser}). Log out another device first.`,
      'device_limit',
    );
  }
}

/** Public key material of a user's ACTIVE devices (Phase 10: safety numbers). Same fields as contact lookup. */
export async function listPublicDevices(
  deps: { users: UserStore; devices: DeviceStore },
  userId: string,
): Promise<LookupDevice[]> {
  const user = await deps.users.findById(userId);
  if (!user) throw new AppError(404, 'User not found', 'not_found');
  const list = await deps.devices.listActive(user.id);
  return list.map((d) => ({
    id: d.id,
    deviceId: d.deviceId,
    platform: d.platform,
    identityKey: d.identityKey,
    signingKey: d.signingKey,
    identityKeySignature: d.identityKeySignature,
  }));
}
