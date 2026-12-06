import type { RegisterDevice } from '@pookie/shared';

export interface UserRecord {
  id: string;
  email: string;
  /** only present when the store was asked for it */
  passwordHash?: string;
  googleSub?: string;
  displayName: string;
  about: string;
}

export interface NewUser {
  email: string;
  passwordHash?: string;
  googleSub?: string;
  displayName: string;
}

export interface UserStore {
  findById(id: string): Promise<UserRecord | null>;
  /** includes passwordHash when set */
  findByEmail(email: string): Promise<UserRecord | null>;
  findByGoogleSub(sub: string): Promise<UserRecord | null>;
  /** Throws AppError 409 `email_taken` on duplicate email. */
  create(data: NewUser): Promise<UserRecord>;
  /** Sets googleSub AND removes passwordHash in one atomic update. */
  linkGoogleAndRemovePassword(id: string, googleSub: string): Promise<UserRecord>;
}

export interface DeviceRecord {
  id: string;
  userId: string;
  /** client uuid */
  deviceId: string;
  name: string;
  platform: 'android' | 'ios';
  identityKey: string;
  signingKey: string;
  identityKeySignature: string;
  fcmToken?: string;
  lastSeenAt: Date;
  createdAt: Date;
  revokedAt?: Date;
}

export type DeviceFields = Pick<
  RegisterDevice,
  'name' | 'platform' | 'identityKey' | 'signingKey' | 'identityKeySignature' | 'fcmToken'
>;

export interface DeviceStore {
  /** null when missing OR revoked */
  findActiveById(id: string): Promise<DeviceRecord | null>;
  /** any state (active or revoked), looked up by the client uuid */
  findByDeviceUuid(deviceUuid: string): Promise<DeviceRecord | null>;
  listActive(userId: string): Promise<DeviceRecord[]>;
  countActive(userId: string): Promise<number>;
  /** Throws AppError 409 `device_id_conflict` on duplicate client uuid. */
  create(userId: string, deviceUuid: string, fields: DeviceFields, now: Date): Promise<DeviceRecord>;
  /** Overwrites keys/name and clears revokedAt. */
  reactivate(id: string, fields: DeviceFields, now: Date): Promise<DeviceRecord>;
  /** true if the device was active and is now revoked */
  revoke(id: string, now: Date): Promise<boolean>;
  /** returns the ids of devices that were active and are now revoked */
  revokeAll(userId: string, now: Date): Promise<string[]>;
  touch(id: string, now: Date): Promise<void>;
}

export interface RefreshRecord {
  id: string;
  userId: string;
  deviceId: string;
  family: string;
  tokenHash: string;
  expiresAt: Date;
  usedAt?: Date;
  revokedAt?: Date;
}

export interface RefreshStore {
  insert(rec: Omit<RefreshRecord, 'id'>): Promise<void>;
  /**
   * ATOMIC: if a token with this hash exists, is unused, not revoked and not expired, mark it used
   * and return it. Otherwise return null. Two concurrent calls can never both succeed.
   */
  consume(tokenHash: string, now: Date): Promise<RefreshRecord | null>;
  findByHash(tokenHash: string): Promise<RefreshRecord | null>;
  revokeFamily(family: string, now: Date): Promise<void>;
  revokeDevice(deviceId: string, now: Date): Promise<void>;
  revokeUser(userId: string, now: Date): Promise<void>;
}
