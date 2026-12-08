import { Group } from '../models/Group';
import { GroupMember } from '../models/GroupMember';
import type {
  BlockStore,
  GroupMemberRecord,
  GroupRecord,
  GroupStore,
  NewScheduled,
  ReportStore,
  ScheduledRecord,
  ScheduledStore,
} from './types';
import { notFound } from '../utils/errors';
import { Types } from 'mongoose';
import { Block, Device, Message, RefreshToken, Report, ScheduledMessage, User, nextInboxSeq } from '../models';
import { AppError } from '../utils/errors';
import type { WireMessage } from '@pookie/shared';
import type {
  DeviceFields,
  DeviceRecord,
  DeviceStore,
  MessageStore,
  NewCopy,
  NewUser,
  RefreshRecord,
  RefreshStore,
  StatusChange,
  UserRecord,
  UserStore,
} from './types';

const oid = (id: string): Types.ObjectId => new Types.ObjectId(id);
const isDuplicateKey = (err: unknown): boolean => (err as { code?: number } | null)?.code === 11000;

// ---- raw (lean) document shapes ----
interface UserLean {
  _id: Types.ObjectId;
  email: string;
  passwordHash?: string;
  googleSub?: string;
  displayName?: string;
  about?: string;
}
interface DeviceLean {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  deviceId: string;
  name: string;
  platform: 'android' | 'ios';
  identityKey: string;
  signingKey: string;
  identityKeySignature: string;
  signedPrekey?: { id: number; publicKey: string; signature: string; createdAt: Date };
  retiredPrekeys?: Array<{ id: number; retiredAt: Date }>;
  fcmToken?: string;
  lastSeenAt?: Date;
  createdAt?: Date;
  revokedAt?: Date;
}
interface RefreshLean {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  device: Types.ObjectId;
  family: string;
  tokenHash: string;
  expiresAt: Date;
  usedAt?: Date;
  revokedAt?: Date;
}

function toUser(d: UserLean): UserRecord {
  const u: UserRecord = {
    id: String(d._id),
    email: d.email,
    displayName: d.displayName ?? '',
    about: d.about ?? '',
  };
  if (d.passwordHash) u.passwordHash = d.passwordHash;
  if (d.googleSub) u.googleSub = d.googleSub;
  return u;
}

function toDevice(d: DeviceLean): DeviceRecord {
  const r: DeviceRecord = {
    id: String(d._id),
    userId: String(d.user),
    deviceId: d.deviceId,
    name: d.name,
    platform: d.platform,
    identityKey: d.identityKey,
    signingKey: d.signingKey,
    identityKeySignature: d.identityKeySignature,
    lastSeenAt: d.lastSeenAt ?? d.createdAt ?? new Date(0),
    createdAt: d.createdAt ?? new Date(0),
  };
  if (d.signedPrekey) {
    r.signedPrekey = {
      id: d.signedPrekey.id,
      publicKey: d.signedPrekey.publicKey,
      signature: d.signedPrekey.signature,
      createdAt: d.signedPrekey.createdAt,
    };
  }
  if (d.retiredPrekeys && d.retiredPrekeys.length > 0) {
    r.retiredPrekeys = d.retiredPrekeys.map((p) => ({ id: p.id, retiredAt: p.retiredAt }));
  }
  if (d.fcmToken) r.fcmToken = d.fcmToken;
  if (d.revokedAt) r.revokedAt = d.revokedAt;
  return r;
}

/** Mongo fields of a device: the signed prekey gets its server-side creation time. */
function deviceDocFields(fields: DeviceFields, now: Date): Record<string, unknown> {
  const { signedPrekey, ...rest } = fields;
  return { ...rest, ...(signedPrekey ? { signedPrekey: { ...signedPrekey, createdAt: now } } : {}) };
}

function toRefresh(d: RefreshLean): RefreshRecord {
  const r: RefreshRecord = {
    id: String(d._id),
    userId: String(d.user),
    deviceId: String(d.device),
    family: d.family,
    tokenHash: d.tokenHash,
    expiresAt: d.expiresAt,
  };
  if (d.usedAt) r.usedAt = d.usedAt;
  if (d.revokedAt) r.revokedAt = d.revokedAt;
  return r;
}

export function createMongoUserStore(): UserStore {
  return {
    async findById(id) {
      const doc = (await User.findById(oid(id)).select('+passwordHash').lean()) as UserLean | null;
      return doc ? toUser(doc) : null;
    },
    async findByEmail(email) {
      const doc = (await User.findOne({ email }).select('+passwordHash').lean()) as UserLean | null;
      return doc ? toUser(doc) : null;
    },
    async findByGoogleSub(sub) {
      const doc = (await User.findOne({ googleSub: sub }).select('+passwordHash').lean()) as UserLean | null;
      return doc ? toUser(doc) : null;
    },
    async create(data: NewUser) {
      try {
        const doc = await User.create({
          email: data.email,
          displayName: data.displayName,
          ...(data.passwordHash ? { passwordHash: data.passwordHash } : {}),
          ...(data.googleSub ? { googleSub: data.googleSub } : {}),
        });
        return toUser({
          _id: doc._id,
          email: doc.email,
          displayName: doc.displayName ?? '',
          about: doc.about ?? '',
          ...(data.passwordHash ? { passwordHash: data.passwordHash } : {}),
          ...(data.googleSub ? { googleSub: data.googleSub } : {}),
        });
      } catch (err) {
        if (isDuplicateKey(err)) throw new AppError(409, 'Email already registered', 'email_taken');
        throw err;
      }
    },
    async linkGoogleAndRemovePassword(id, googleSub) {
      try {
        const doc = (await User.findByIdAndUpdate(
          oid(id),
          { $set: { googleSub }, $unset: { passwordHash: 1 } },
          { new: true },
        ).lean()) as UserLean | null;
        if (!doc) throw new AppError(404, 'Account not found', 'not_found');
        return toUser(doc);
      } catch (err) {
        if (isDuplicateKey(err)) throw new AppError(409, 'Google account already linked', 'google_conflict');
        throw err;
      }
    },
  };
}

export function createMongoDeviceStore(): DeviceStore {
  return {
    async findActiveById(id) {
      const doc = (await Device.findOne({ _id: oid(id), revokedAt: null }).lean()) as DeviceLean | null;
      return doc ? toDevice(doc) : null;
    },
    async findByDeviceUuid(deviceUuid) {
      const doc = (await Device.findOne({ deviceId: deviceUuid }).lean()) as DeviceLean | null;
      return doc ? toDevice(doc) : null;
    },
    async listActive(userId) {
      const docs = (await Device.find({ user: oid(userId), revokedAt: null })
        .sort({ createdAt: 1 })
        .lean()) as unknown as DeviceLean[];
      return docs.map(toDevice);
    },
    countActive(userId) {
      return Device.countDocuments({ user: oid(userId), revokedAt: null });
    },
    async create(userId, deviceUuid, fields: DeviceFields, now) {
      try {
        const doc = await Device.create({
          user: oid(userId),
          deviceId: deviceUuid,
          ...deviceDocFields(fields, now),
          lastSeenAt: now,
        });
        const lean = doc.toObject() as unknown as DeviceLean;
        return toDevice(lean);
      } catch (err) {
        if (isDuplicateKey(err)) throw new AppError(409, 'Device id already in use', 'device_id_conflict');
        throw err;
      }
    },
    async reactivate(id, fields: DeviceFields, now) {
      const doc = (await Device.findByIdAndUpdate(
        oid(id),
        {
          $set: { ...deviceDocFields(fields, now), lastSeenAt: now },
          // a fresh login starts a fresh prekey history (docs/PROTOCOL.md section 26.2)
          $unset: { revokedAt: 1, retiredPrekeys: 1, ...(fields.signedPrekey ? {} : { signedPrekey: 1 }) },
        },
        { new: true },
      ).lean()) as DeviceLean | null;
      if (!doc) throw new AppError(404, 'Device not found', 'not_found');
      return toDevice(doc);
    },
    async rotatePrekey(id, prekey, now, keepSeconds) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const cur = (await Device.findOne({ _id: oid(id), revokedAt: null }).lean()) as DeviceLean | null;
        if (!cur) return { ok: false, reason: 'missing' };
        const oldId = cur.signedPrekey?.id;
        if (oldId !== undefined && prekey.id <= oldId) return { ok: false, reason: 'reused' };
        const cutoff = now.getTime() - keepSeconds * 1000;
        const kept = (cur.retiredPrekeys ?? []).filter((p) => p.retiredAt.getTime() > cutoff);
        const retired = oldId !== undefined ? [...kept, { id: oldId, retiredAt: now }] : kept;
        // optimistic concurrency: only apply if nobody rotated in between
        const res = await Device.updateOne(
          { _id: oid(id), revokedAt: null, ...(oldId !== undefined ? { 'signedPrekey.id': oldId } : { signedPrekey: null }) },
          { $set: { signedPrekey: { ...prekey, createdAt: now }, retiredPrekeys: retired } },
        );
        if (res.modifiedCount > 0) return { ok: true, retiredAt: oldId !== undefined ? now : null };
      }
      return { ok: false, reason: 'reused' };
    },
    async revoke(id, now) {
      const res = await Device.updateOne({ _id: oid(id), revokedAt: null }, { $set: { revokedAt: now } });
      return res.modifiedCount > 0;
    },
    async revokeAll(userId, now) {
      const active = (await Device.find({ user: oid(userId), revokedAt: null }).select('_id').lean()) as unknown as {
        _id: Types.ObjectId;
      }[];
      if (active.length === 0) return [];
      await Device.updateMany({ user: oid(userId), revokedAt: null }, { $set: { revokedAt: now } });
      return active.map((d) => String(d._id));
    },
    async touch(id, now) {
      await Device.updateOne({ _id: oid(id) }, { $set: { lastSeenAt: now } });
    },
    async setPushToken(id, token) {
      if (token === null) {
        const res = await Device.updateOne({ _id: oid(id), revokedAt: null }, { $unset: { fcmToken: 1 } });
        return res.matchedCount > 0;
      }
      const res = await Device.updateOne({ _id: oid(id), revokedAt: null }, { $set: { fcmToken: token } });
      if (res.matchedCount === 0) return false;
      await Device.updateMany({ fcmToken: token, _id: { $ne: oid(id) } }, { $unset: { fcmToken: 1 } });
      return true;
    },
    async clearPushToken(token) {
      await Device.updateMany({ fcmToken: token }, { $unset: { fcmToken: 1 } });
    },
  };
}

export function createMongoRefreshStore(): RefreshStore {
  return {
    async insert(rec) {
      await RefreshToken.create({
        user: oid(rec.userId),
        device: oid(rec.deviceId),
        family: rec.family,
        tokenHash: rec.tokenHash,
        expiresAt: rec.expiresAt,
      });
    },
    async consume(tokenHash, now) {
      // One atomic findOneAndUpdate: only ONE concurrent caller can flip usedAt from null to a date.
      const doc = (await RefreshToken.findOneAndUpdate(
        { tokenHash, usedAt: null, revokedAt: null, expiresAt: { $gt: now } },
        { $set: { usedAt: now } },
        { new: false },
      ).lean()) as RefreshLean | null;
      return doc ? toRefresh(doc) : null;
    },
    async findByHash(tokenHash) {
      const doc = (await RefreshToken.findOne({ tokenHash }).lean()) as RefreshLean | null;
      return doc ? toRefresh(doc) : null;
    },
    async revokeFamily(family, now) {
      await RefreshToken.updateMany({ family, revokedAt: null }, { $set: { revokedAt: now } });
    },
    async revokeDevice(deviceId, now) {
      await RefreshToken.updateMany({ device: oid(deviceId), revokedAt: null }, { $set: { revokedAt: now } });
    },
    async revokeUser(userId, now) {
      await RefreshToken.updateMany({ user: oid(userId), revokedAt: null }, { $set: { revokedAt: now } });
    },
  };
}

// ---------------- messages ----------------
interface MessageLean {
  _id: Types.ObjectId;
  owner: Types.ObjectId;
  seq: number;
  messageId: string;
  sender: Types.ObjectId;
  senderDevice: string;
  conversationId: string;
  kind: 'direct' | 'group';
  class: WireMessage['class'];
  clientId: string;
  envelopes?: WireMessage['envelopes'];
  groupPayload?: WireMessage['groupPayload'];
  status: WireMessage['status'];
  createdAt: Date;
  expiresAt?: Date;
}

function toWire(m: MessageLean): WireMessage {
  const wire: WireMessage = {
    seq: m.seq,
    messageId: m.messageId,
    sender: m.sender.toHexString(),
    senderDevice: m.senderDevice,
    conversationId: m.conversationId,
    kind: m.kind,
    class: m.class,
    clientId: m.clientId,
    status: m.status,
    createdAt: m.createdAt.toISOString(),
  };
  if (m.envelopes) {
    wire.envelopes = m.envelopes.map((e) => ({
      deviceId: e.deviceId,
      ...(e.prekeyId !== undefined && e.prekeyId !== null ? { prekeyId: e.prekeyId } : {}),
      ephemeralPublicKey: e.ephemeralPublicKey,
      nonce: e.nonce,
      ciphertext: e.ciphertext,
    }));
  }
  if (m.groupPayload) wire.groupPayload = m.groupPayload;
  if (m.expiresAt) wire.expiresAt = m.expiresAt.toISOString();
  return wire;
}

export function createMongoMessageStore(): MessageStore {
  const changes = (docs: MessageLean[], status: StatusChange['status']): StatusChange[] =>
    docs.map((d) => ({ sender: d.sender.toHexString(), messageId: d.messageId, clientId: d.clientId, status }));

  return {
    async addCopy(copy: NewCopy) {
      const key = { owner: oid(copy.owner), sender: oid(copy.sender), clientId: copy.clientId };
      const existing = await Message.findOne(key).lean<MessageLean>();
      if (existing) return { message: toWire(existing), created: false };

      const seq = await nextInboxSeq(copy.owner);
      try {
        const doc = await Message.create({
          ...key,
          seq,
          messageId: copy.messageId,
          senderDevice: copy.senderDevice,
          conversationId: copy.conversationId,
          kind: copy.kind ?? 'direct',
          class: copy.class,
          ...(copy.envelopes ? { envelopes: copy.envelopes } : {}),
          ...(copy.groupPayload ? { groupPayload: copy.groupPayload } : {}),
          ...(copy.expiresAt ? { expiresAt: copy.expiresAt } : {}),
        });
        return { message: toWire(doc.toObject() as unknown as MessageLean), created: true };
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        // two retries of the same clientId raced: the other one won
        const winner = await Message.findOne(key).lean<MessageLean>();
        if (!winner) throw err;
        return { message: toWire(winner), created: false };
      }
    },

    async listAfter(owner, afterSeq, limit) {
      const docs = await Message.find({ owner: oid(owner), seq: { $gt: afterSeq } })
        .sort({ seq: 1 })
        .limit(limit)
        .lean<MessageLean[]>();
      return docs.map(toWire);
    },

    async markDelivered(owner, seqs, now) {
      const filter = { owner: oid(owner), seq: { $in: seqs }, sender: { $ne: oid(owner) }, status: 'sent' };
      const docs = await Message.find(filter).lean<MessageLean[]>();
      if (docs.length === 0) return [];
      await Message.updateMany(
        { _id: { $in: docs.map((d) => d._id) }, status: 'sent' },
        { $set: { status: 'delivered', deliveredAt: now } },
      );
      return changes(docs, 'delivered');
    },

    async markRead(owner, conversationId, upToSeq, now) {
      const filter = {
        owner: oid(owner),
        conversationId,
        seq: { $lte: upToSeq },
        sender: { $ne: oid(owner) },
        status: { $in: ['sent', 'delivered'] },
      };
      const docs = await Message.find(filter).limit(500).lean<MessageLean[]>();
      if (docs.length === 0) return [];
      await Message.updateMany(
        { _id: { $in: docs.map((d) => d._id) } },
        { $set: { status: 'read', readAt: now } },
      );
      // a message read before it was acked as delivered still counts as delivered
      await Message.updateMany(
        { _id: { $in: docs.map((d) => d._id) }, deliveredAt: { $exists: false } },
        { $set: { deliveredAt: now } },
      );
      return changes(docs, 'read');
    },

    async isBlocked(blocker, blocked) {
      return (await Block.exists({ blocker: oid(blocker), blocked: oid(blocked) })) !== null;
    },
  };
}

// ---------------- groups ----------------
interface GroupLean {
  _id: Types.ObjectId;
  createdBy: Types.ObjectId;
  memberCount: number;
  senderKeyEpoch: number;
  disappearingSeconds: number;
}

interface GroupMemberLean {
  group: Types.ObjectId;
  user: Types.ObjectId;
  role: GroupMemberRecord['role'];
  addedBy?: Types.ObjectId;
  joinedAt: Date;
  removedAt?: Date;
}

const toGroup = (g: GroupLean): GroupRecord => ({
  id: g._id.toHexString(),
  createdBy: g.createdBy.toHexString(),
  memberCount: g.memberCount,
  senderKeyEpoch: g.senderKeyEpoch,
  disappearingSeconds: g.disappearingSeconds,
});

const toMember = (m: GroupMemberLean): GroupMemberRecord => ({
  groupId: m.group.toHexString(),
  userId: m.user.toHexString(),
  role: m.role,
  ...(m.addedBy ? { addedBy: m.addedBy.toHexString() } : {}),
  joinedAt: m.joinedAt,
  ...(m.removedAt ? { removedAt: m.removedAt } : {}),
});

export function createMongoGroupStore(): GroupStore {
  return {
    async create(ownerId, memberIds, now) {
      const uniqueOthers = [...new Set(memberIds.filter((id) => id !== ownerId))];
      const total = 1 + uniqueOthers.length;
      const doc = await Group.create({
        createdBy: oid(ownerId),
        memberCount: total,
        senderKeyEpoch: 0,
      });
      const rows = [
        { group: doc._id, user: oid(ownerId), role: 'owner' as const, addedBy: oid(ownerId), joinedAt: now },
        ...uniqueOthers.map((u) => ({ group: doc._id, user: oid(u), role: 'member' as const, addedBy: oid(ownerId), joinedAt: now })),
      ];
      const created = await GroupMember.insertMany(rows);
      return {
        group: toGroup(doc.toObject() as unknown as GroupLean),
        members: created.map((c) => toMember(c.toObject() as unknown as GroupMemberLean)),
      };
    },

    async findById(groupId) {
      const doc = await Group.findOne({ _id: oid(groupId), deletedAt: { $exists: false } }).lean<GroupLean>();
      return doc ? toGroup(doc) : null;
    },

    async listForUser(userId) {
      const memberships = await GroupMember.find({ user: oid(userId), removedAt: { $exists: false } }).lean<GroupMemberLean[]>();
      if (memberships.length === 0) return [];
      const groups = await Group.find({
        _id: { $in: memberships.map((m) => m.group) },
        deletedAt: { $exists: false },
      }).lean<GroupLean[]>();
      return groups.map(toGroup);
    },

    async listActiveMembers(groupId) {
      const docs = await GroupMember.find({ group: oid(groupId), removedAt: { $exists: false } }).lean<GroupMemberLean[]>();
      return docs.map(toMember);
    },

    async findActiveMember(groupId, userId) {
      const doc = await GroupMember.findOne({
        group: oid(groupId),
        user: oid(userId),
        removedAt: { $exists: false },
      }).lean<GroupMemberLean>();
      return doc ? toMember(doc) : null;
    },

    async addMembers(groupId, actorId, userIds, now) {
      const added: GroupMemberRecord[] = [];
      for (const uid of [...new Set(userIds)]) {
        const existing = await GroupMember.findOne({ group: oid(groupId), user: oid(uid) }).lean<GroupMemberLean>();
        if (existing && !existing.removedAt) continue;
        const doc = await GroupMember.findOneAndUpdate(
          { group: oid(groupId), user: oid(uid) },
          { $set: { role: 'member', addedBy: oid(actorId), joinedAt: now }, $unset: { removedAt: 1 } },
          { upsert: true, new: true },
        ).lean<GroupMemberLean>();
        if (doc) added.push(toMember(doc));
      }
      const count = await GroupMember.countDocuments({ group: oid(groupId), removedAt: { $exists: false } });
      const grp = await Group.findByIdAndUpdate(
        oid(groupId),
        { $set: { memberCount: count } },
        { new: true },
      ).lean<GroupLean>();
      if (!grp) throw notFound('Group not found');
      return { group: toGroup(grp), added };
    },

    async removeMemberAndBumpEpoch(groupId, targetUserId, nextOwnerId, now) {
      await GroupMember.updateOne(
        { group: oid(groupId), user: oid(targetUserId), removedAt: { $exists: false } },
        { $set: { removedAt: now } },
      );
      if (nextOwnerId) {
        await GroupMember.updateOne(
          { group: oid(groupId), user: oid(nextOwnerId), removedAt: { $exists: false } },
          { $set: { role: 'owner' } },
        );
      }
      const count = await GroupMember.countDocuments({ group: oid(groupId), removedAt: { $exists: false } });
      const grp = await Group.findByIdAndUpdate(
        oid(groupId),
        {
          $inc: { senderKeyEpoch: 1 },
          $set: { memberCount: count, ...(count === 0 ? { deletedAt: now } : {}) },
        },
        { new: true },
      ).lean<GroupLean>();
      if (!grp) throw notFound('Group not found');
      return { group: toGroup(grp) };
    },

    async setMemberRole(groupId, targetUserId, role) {
      const doc = await GroupMember.findOneAndUpdate(
        { group: oid(groupId), user: oid(targetUserId), removedAt: { $exists: false } },
        { $set: { role } },
        { new: true },
      ).lean<GroupMemberLean>();
      return doc ? toMember(doc) : null;
    },

    async transferOwnership(groupId, oldOwnerId, newOwnerId) {
      const target = await GroupMember.findOne({
        group: oid(groupId),
        user: oid(newOwnerId),
        removedAt: { $exists: false },
      }).lean<GroupMemberLean>();
      if (!target) return false;
      await GroupMember.updateOne({ group: oid(groupId), user: oid(oldOwnerId) }, { $set: { role: 'admin' } });
      await GroupMember.updateOne({ group: oid(groupId), user: oid(newOwnerId) }, { $set: { role: 'owner' } });
      return true;
    },
  };
}

// ---------------- block / report (Phase 10b) ----------------
export function createMongoBlockStore(): BlockStore {
  return {
    async add(blocker, blocked, now) {
      const res = await Block.updateOne(
        { blocker: oid(blocker), blocked: oid(blocked) },
        { $setOnInsert: { createdAt: now } },
        { upsert: true },
      );
      return { created: res.upsertedCount > 0 };
    },
    async remove(blocker, blocked) {
      const res = await Block.deleteOne({ blocker: oid(blocker), blocked: oid(blocked) });
      return res.deletedCount > 0;
    },
    async list(blocker) {
      const docs = await Block.find({ blocker: oid(blocker) })
        .sort({ createdAt: -1 })
        .limit(1000)
        .lean<Array<{ blocked: Types.ObjectId; createdAt: Date }>>();
      return docs.map((d) => ({ userId: d.blocked.toHexString(), createdAt: d.createdAt }));
    },
  };
}

export function createMongoReportStore(): ReportStore {
  return {
    async create(r) {
      const doc = await Report.create({
        reporter: oid(r.reporter),
        reportedUser: oid(r.reportedUser),
        reason: r.reason,
        ...(r.note ? { note: r.note } : {}),
        evidence: r.evidence,
      });
      return { id: doc.id as string };
    },
  };
}

// ---- scheduled messages (Phase 11b) ----
interface ScheduledLean {
  _id: Types.ObjectId;
  owner: Types.ObjectId;
  senderDevice: string;
  clientId: string;
  kind: 'direct' | 'group';
  to?: Types.ObjectId;
  group?: Types.ObjectId;
  class: 'text' | 'media' | 'control';
  envelopes?: ScheduledRecord['envelopes'];
  groupPayload?: ScheduledRecord['groupPayload'];
  expiresInSeconds?: number;
  scheduledFor: Date;
  status: ScheduledRecord['status'];
  failureReason?: string;
  sentAt?: Date;
  attempts?: number;
  lockedUntil?: Date;
  createdAt: Date;
  updatedAt: Date;
}

function toScheduled(d: ScheduledLean): ScheduledRecord {
  return {
    id: d._id.toHexString(),
    owner: d.owner.toHexString(),
    senderDevice: d.senderDevice,
    clientId: d.clientId,
    kind: d.kind,
    ...(d.to ? { to: d.to.toHexString() } : {}),
    ...(d.group ? { group: d.group.toHexString() } : {}),
    class: d.class === 'media' ? 'media' : 'text',
    ...(d.envelopes ? { envelopes: d.envelopes } : {}),
    ...(d.groupPayload ? { groupPayload: d.groupPayload } : {}),
    ...(d.expiresInSeconds ? { expiresInSeconds: d.expiresInSeconds } : {}),
    scheduledFor: d.scheduledFor,
    status: d.status,
    ...(d.failureReason ? { failureReason: d.failureReason } : {}),
    ...(d.sentAt ? { sentAt: d.sentAt } : {}),
    attempts: d.attempts ?? 0,
    ...(d.lockedUntil ? { lockedUntil: d.lockedUntil } : {}),
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

/** Removing these fields is what makes a finished item harmless: the ciphertext must not outlive its purpose. */
const DROP_CIPHERTEXT = { envelopes: 1, groupPayload: 1, lockedUntil: 1 } as const;

export function createMongoScheduledStore(): ScheduledStore {
  const one = async (filter: Record<string, unknown>): Promise<ScheduledRecord | null> => {
    const doc = await ScheduledMessage.findOne(filter).lean<ScheduledLean>();
    return doc ? toScheduled(doc) : null;
  };
  return {
    async create(n: NewScheduled) {
      try {
        const doc = await ScheduledMessage.create({
          owner: oid(n.owner),
          senderDevice: n.senderDevice,
          clientId: n.clientId,
          kind: n.kind,
          ...(n.to ? { to: oid(n.to) } : {}),
          ...(n.group ? { group: oid(n.group) } : {}),
          class: n.class,
          ...(n.envelopes ? { envelopes: n.envelopes } : {}),
          ...(n.groupPayload ? { groupPayload: n.groupPayload } : {}),
          ...(n.expiresInSeconds ? { expiresInSeconds: n.expiresInSeconds } : {}),
          scheduledFor: n.scheduledFor,
        });
        return { record: toScheduled(doc.toObject() as unknown as ScheduledLean), created: true };
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        const existing = await one({ owner: oid(n.owner), clientId: n.clientId });
        if (!existing) throw err;
        return { record: existing, created: false };
      }
    },
    find: (owner, clientId) => one({ owner: oid(owner), clientId }),
    async listRecent(owner, since) {
      const docs = await ScheduledMessage.find({
        owner: oid(owner),
        $or: [{ status: 'pending' }, { updatedAt: { $gte: since } }],
      })
        .sort({ scheduledFor: 1 })
        .limit(300)
        .lean<ScheduledLean[]>();
      return docs.map(toScheduled);
    },
    countPending: (owner) => ScheduledMessage.countDocuments({ owner: oid(owner), status: 'pending' }),
    async replace(owner, clientId, fields, now) {
      const set: Record<string, unknown> = { class: fields.class, scheduledFor: fields.scheduledFor, attempts: 0 };
      if (fields.envelopes) set.envelopes = fields.envelopes;
      if (fields.groupPayload) set.groupPayload = fields.groupPayload;
      const update: Record<string, unknown> = { $set: set, $unset: { lockedUntil: 1, failureReason: 1 } };
      if (fields.expiresInSeconds) set.expiresInSeconds = fields.expiresInSeconds;
      else (update.$unset as Record<string, unknown>).expiresInSeconds = 1;
      const doc = await ScheduledMessage.findOneAndUpdate(
        {
          owner: oid(owner),
          clientId,
          status: 'pending',
          $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: null }, { lockedUntil: { $lte: now } }],
        },
        update,
        { new: true },
      ).lean<ScheduledLean>();
      return doc ? toScheduled(doc) : null;
    },
    async cancel(owner, clientId) {
      const doc = await ScheduledMessage.findOneAndUpdate(
        { owner: oid(owner), clientId, status: 'pending' },
        { $set: { status: 'cancelled' }, $unset: DROP_CIPHERTEXT },
        { new: true },
      ).lean<ScheduledLean>();
      if (doc) return toScheduled(doc);
      return one({ owner: oid(owner), clientId });
    },
    async claimDue(now, leaseMs) {
      const doc = await ScheduledMessage.findOneAndUpdate(
        {
          status: 'pending',
          scheduledFor: { $lte: now },
          $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: null }, { lockedUntil: { $lte: now } }],
        },
        { $set: { lockedUntil: new Date(now.getTime() + leaseMs) } },
        { new: true, sort: { scheduledFor: 1 } },
      ).lean<ScheduledLean>();
      return doc ? toScheduled(doc) : null;
    },
    async markSent(id, now) {
      await ScheduledMessage.updateOne({ _id: oid(id) }, { $set: { status: 'sent', sentAt: now }, $unset: DROP_CIPHERTEXT });
    },
    async markFailed(id, reason, _now) {
      await ScheduledMessage.updateOne(
        { _id: oid(id) },
        { $set: { status: 'failed', failureReason: reason }, $unset: DROP_CIPHERTEXT },
      );
    },
    async retryLater(id, attempts, at) {
      await ScheduledMessage.updateOne({ _id: oid(id) }, { $set: { attempts, lockedUntil: at } });
    },
    async purgeFinished(before) {
      const res = await ScheduledMessage.deleteMany({
        status: { $in: ['sent', 'cancelled', 'failed'] },
        updatedAt: { $lt: before },
      });
      return res.deletedCount ?? 0;
    },
  };
}
