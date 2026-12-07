import type {
  DeliveryStatus,
  Envelope,
  GroupPayload,
  GroupRole,
  MessageClass,
  RegisterDevice,
  ReportReason,
  WireMessage,
} from '@pookie/shared';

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
  /**
   * Saves (or with `null` clears) the push token of ONE active device. A token belongs to exactly one
   * device: it is removed from every other device first (a phone that changed accounts must not keep
   * waking the previous account's device row). Returns false when the device is missing or revoked.
   */
  setPushToken(id: string, token: string | null): Promise<boolean>;
  /** Forgets a token the push service reported as dead (`DeviceNotRegistered`). */
  clearPushToken(token: string): Promise<void>;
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

/** One inbox entry to store (a direct message creates one per receiving user). */
export interface NewCopy {
  owner: string;
  messageId: string;
  sender: string;
  /** client uuid of the sending device */
  senderDevice: string;
  conversationId: string;
  class: MessageClass;
  clientId: string;
  kind?: 'direct' | 'group';
  envelopes?: Envelope[];
  groupPayload?: GroupPayload;
  expiresAt?: Date;
}

/** A message whose delivery state changed; the SENDER is told about it. */
export interface StatusChange {
  sender: string;
  messageId: string;
  clientId: string;
  status: DeliveryStatus;
}

export interface MessageStore {
  /**
   * Idempotent on (owner, sender, clientId): when that copy already exists it is returned with
   * created=false and nothing is written. Allocates the owner's next inbox `seq`.
   */
  addCopy(copy: NewCopy): Promise<{ message: WireMessage; created: boolean }>;
  /** Up to `limit` entries with seq > afterSeq, ascending. */
  listAfter(owner: string, afterSeq: number, limit: number): Promise<WireMessage[]>;
  /** sent -> delivered for messages SENT BY OTHERS to `owner`. Returns only the ones that changed. */
  markDelivered(owner: string, seqs: number[], now: Date): Promise<StatusChange[]>;
  /** sent|delivered -> read for messages from others in one conversation up to `upToSeq`. */
  markRead(owner: string, conversationId: string, upToSeq: number, now: Date): Promise<StatusChange[]>;
  /** true when `blocker` has blocked `blocked` */
  isBlocked(blocker: string, blocked: string): Promise<boolean>;
}

export interface GroupRecord {
  id: string;
  createdBy: string;
  memberCount: number;
  senderKeyEpoch: number;
  disappearingSeconds: number;
}

export interface GroupMemberRecord {
  groupId: string;
  userId: string;
  role: GroupRole;
  addedBy?: string;
  joinedAt: Date;
  removedAt?: Date;
}

export interface GroupStore {
  create(ownerId: string, memberIds: string[], now: Date): Promise<{ group: GroupRecord; members: GroupMemberRecord[] }>;
  findById(groupId: string): Promise<GroupRecord | null>;
  listForUser(userId: string): Promise<GroupRecord[]>;
  listActiveMembers(groupId: string): Promise<GroupMemberRecord[]>;
  findActiveMember(groupId: string, userId: string): Promise<GroupMemberRecord | null>;
  addMembers(groupId: string, actorId: string, userIds: string[], now: Date): Promise<{ group: GroupRecord; added: GroupMemberRecord[] }>;
  removeMemberAndBumpEpoch(groupId: string, targetUserId: string, nextOwnerId: string | null, now: Date): Promise<{ group: GroupRecord }>;
  setMemberRole(groupId: string, targetUserId: string, role: GroupRole): Promise<GroupMemberRecord | null>;
  transferOwnership(groupId: string, oldOwnerId: string, newOwnerId: string): Promise<boolean>;
}

/** Phase 10b: one-directional blocks (PROTOCOL.md section 21). `MessageStore.isBlocked` is the read used on the message path. */
export interface BlockStore {
  /** Idempotent. `created` is false when the block already existed. */
  add(blocker: string, blocked: string, now: Date): Promise<{ created: boolean }>;
  /** Idempotent. Returns whether a block was removed. */
  remove(blocker: string, blocked: string): Promise<boolean>;
  /** Newest first. */
  list(blocker: string): Promise<Array<{ userId: string; createdAt: Date }>>;
}

export interface NewReport {
  reporter: string;
  reportedUser: string;
  reason: ReportReason;
  note?: string;
  evidence: Array<{ messageId: string; sentAt: Date; plaintext: string }>;
}

export interface ReportStore {
  create(report: NewReport): Promise<{ id: string }>;
}
