import { Types } from 'mongoose';
import { Block, Device, Message, RefreshToken, User, nextInboxSeq } from '../models';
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
  if (d.fcmToken) r.fcmToken = d.fcmToken;
  if (d.revokedAt) r.revokedAt = d.revokedAt;
  return r;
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
          ...fields,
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
        { $set: { ...fields, lastSeenAt: now }, $unset: { revokedAt: 1 } },
        { new: true },
      ).lean()) as DeviceLean | null;
      if (!doc) throw new AppError(404, 'Device not found', 'not_found');
      return toDevice(doc);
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
          kind: 'direct',
          class: copy.class,
          envelopes: copy.envelopes,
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
