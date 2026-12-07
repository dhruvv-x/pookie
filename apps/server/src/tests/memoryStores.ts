import { randomUUID } from 'node:crypto';
import { AppError } from '../utils/errors';
import type { GroupRole } from '@pookie/shared';
import type {
  BlockStore,
  DeviceFields,
  NewReport,
  ReportStore,
  GroupMemberRecord,
  GroupRecord,
  GroupStore,
  DeviceRecord,
  DeviceStore,
  NewUser,
  RefreshRecord,
  RefreshStore,
  UserRecord,
  UserStore,
} from '../stores/types';

/** In-memory stores with the same contracts as the Mongo ones. Used by unit tests (no database needed). */

export class MemoryUserStore implements UserStore {
  readonly users = new Map<string, UserRecord>();

  async findById(id: string) {
    const u = this.users.get(id);
    return u ? { ...u } : null;
  }
  async findByEmail(email: string) {
    for (const u of this.users.values()) if (u.email === email) return { ...u };
    return null;
  }
  async findByGoogleSub(sub: string) {
    for (const u of this.users.values()) if (u.googleSub === sub) return { ...u };
    return null;
  }
  async create(data: NewUser) {
    if (await this.findByEmail(data.email)) throw new AppError(409, 'Email already registered', 'email_taken');
    const u: UserRecord = { id: randomUUID().replace(/-/g, '').slice(0, 24), email: data.email, displayName: data.displayName, about: '' };
    if (data.passwordHash) u.passwordHash = data.passwordHash;
    if (data.googleSub) u.googleSub = data.googleSub;
    this.users.set(u.id, u);
    return { ...u };
  }
  async linkGoogleAndRemovePassword(id: string, googleSub: string) {
    const u = this.users.get(id);
    if (!u) throw new AppError(404, 'Account not found', 'not_found');
    u.googleSub = googleSub;
    delete u.passwordHash;
    return { ...u };
  }
}

export class MemoryDeviceStore implements DeviceStore {
  readonly devices = new Map<string, DeviceRecord>();

  async findActiveById(id: string) {
    const d = this.devices.get(id);
    return d && !d.revokedAt ? { ...d } : null;
  }
  async findByDeviceUuid(deviceUuid: string) {
    for (const d of this.devices.values()) if (d.deviceId === deviceUuid) return { ...d };
    return null;
  }
  async listActive(userId: string) {
    return [...this.devices.values()].filter((d) => d.userId === userId && !d.revokedAt).map((d) => ({ ...d }));
  }
  async countActive(userId: string) {
    return (await this.listActive(userId)).length;
  }
  async create(userId: string, deviceUuid: string, fields: DeviceFields, now: Date) {
    if (await this.findByDeviceUuid(deviceUuid)) throw new AppError(409, 'Device id already in use', 'device_id_conflict');
    const d: DeviceRecord = {
      id: randomUUID().replace(/-/g, '').slice(0, 24),
      userId,
      deviceId: deviceUuid,
      name: fields.name,
      platform: fields.platform,
      identityKey: fields.identityKey,
      signingKey: fields.signingKey,
      identityKeySignature: fields.identityKeySignature,
      lastSeenAt: now,
      createdAt: now,
    };
    this.devices.set(d.id, d);
    return { ...d };
  }
  async reactivate(id: string, fields: DeviceFields, now: Date) {
    const d = this.devices.get(id);
    if (!d) throw new AppError(404, 'Device not found', 'not_found');
    Object.assign(d, fields, { lastSeenAt: now });
    delete d.revokedAt;
    return { ...d };
  }
  async revoke(id: string, now: Date) {
    const d = this.devices.get(id);
    if (!d || d.revokedAt) return false;
    d.revokedAt = now;
    return true;
  }
  async revokeAll(userId: string, now: Date) {
    const ids: string[] = [];
    for (const d of this.devices.values()) {
      if (d.userId === userId && !d.revokedAt) {
        d.revokedAt = now;
        ids.push(d.id);
      }
    }
    return ids;
  }
  async touch(id: string, now: Date) {
    const d = this.devices.get(id);
    if (d) d.lastSeenAt = now;
  }
  async setPushToken(id: string, token: string | null) {
    const d = this.devices.get(id);
    if (!d || d.revokedAt) return false;
    if (token === null) {
      delete d.fcmToken;
      return true;
    }
    for (const other of this.devices.values()) if (other.id !== id && other.fcmToken === token) delete other.fcmToken;
    d.fcmToken = token;
    return true;
  }
  async clearPushToken(token: string) {
    for (const d of this.devices.values()) if (d.fcmToken === token) delete d.fcmToken;
  }
}

export class MemoryRefreshStore implements RefreshStore {
  readonly tokens = new Map<string, RefreshRecord>();

  async insert(rec: Omit<RefreshRecord, 'id'>) {
    this.tokens.set(rec.tokenHash, { ...rec, id: randomUUID() });
  }
  async consume(tokenHash: string, now: Date) {
    const r = this.tokens.get(tokenHash);
    if (!r || r.usedAt || r.revokedAt || r.expiresAt <= now) return null;
    r.usedAt = now; // synchronous check-and-set: same guarantee as Mongo's findOneAndUpdate
    return { ...r };
  }
  async findByHash(tokenHash: string) {
    const r = this.tokens.get(tokenHash);
    return r ? { ...r } : null;
  }
  async revokeFamily(family: string, now: Date) {
    for (const r of this.tokens.values()) if (r.family === family && !r.revokedAt) r.revokedAt = now;
  }
  async revokeDevice(deviceId: string, now: Date) {
    for (const r of this.tokens.values()) if (r.deviceId === deviceId && !r.revokedAt) r.revokedAt = now;
  }
  async revokeUser(userId: string, now: Date) {
    for (const r of this.tokens.values()) if (r.userId === userId && !r.revokedAt) r.revokedAt = now;
  }
}

export class MemoryGroupStore implements GroupStore {
readonly groups = new Map<string, GroupRecord & { deletedAt?: Date }>();
readonly members = new Map<string, GroupMemberRecord>();
private key(groupId: string, userId: string): string {
return groupId + ':' + userId;
}
async create(ownerId: string, memberIds: string[], now: Date) {
const id = randomUUID().replace(/-/g, '').slice(0, 24);
const uniqueOthers = [...new Set(memberIds.filter((u) => u !== ownerId))];
const group: GroupRecord = {
id,
createdBy: ownerId,
memberCount: 1 + uniqueOthers.length,
senderKeyEpoch: 0,
disappearingSeconds: 0,
};
this.groups.set(id, { ...group });
const created: GroupMemberRecord[] = [
{ groupId: id, userId: ownerId, role: 'owner', addedBy: ownerId, joinedAt: now },
...uniqueOthers.map((u) => ({ groupId: id, userId: u, role: 'member' as const, addedBy: ownerId, joinedAt: now })),
];
for (const m of created) this.members.set(this.key(id, m.userId), { ...m });
return { group: { ...group }, members: created.map((m) => ({ ...m })) };
}
async findById(groupId: string) {
const g = this.groups.get(groupId);
if (!g || g.deletedAt) return null;
return { id: g.id, createdBy: g.createdBy, memberCount: g.memberCount, senderKeyEpoch: g.senderKeyEpoch, disappearingSeconds: g.disappearingSeconds };
}
async listForUser(userId: string) {
const out: GroupRecord[] = [];
for (const m of this.members.values()) {
if (m.userId === userId && !m.removedAt) {
const g = await this.findById(m.groupId);
if (g) out.push(g);
}
}
return out;
}
async listActiveMembers(groupId: string) {
return [...this.members.values()]
.filter((m) => m.groupId === groupId && !m.removedAt)
.map((m) => ({ ...m }));
}
async findActiveMember(groupId: string, userId: string) {
const m = this.members.get(this.key(groupId, userId));
return m && !m.removedAt ? { ...m } : null;
}
async addMembers(groupId: string, actorId: string, userIds: string[], now: Date) {
const g = this.groups.get(groupId);
if (!g || g.deletedAt) throw new AppError(404, 'Group not found', 'not_found');
const added: GroupMemberRecord[] = [];
for (const uid of [...new Set(userIds)]) {
const existing = this.members.get(this.key(groupId, uid));
if (existing && !existing.removedAt) continue;
const rec: GroupMemberRecord = { groupId, userId: uid, role: 'member', addedBy: actorId, joinedAt: now };
this.members.set(this.key(groupId, uid), rec);
added.push({ ...rec });
}
const active = await this.listActiveMembers(groupId);
g.memberCount = active.length;
return { group: { id: g.id, createdBy: g.createdBy, memberCount: g.memberCount, senderKeyEpoch: g.senderKeyEpoch, disappearingSeconds: g.disappearingSeconds }, added };
}
async removeMemberAndBumpEpoch(groupId: string, targetUserId: string, nextOwnerId: string | null, now: Date) {
const g = this.groups.get(groupId);
if (!g || g.deletedAt) throw new AppError(404, 'Group not found', 'not_found');
const m = this.members.get(this.key(groupId, targetUserId));
if (m && !m.removedAt) m.removedAt = now;
if (nextOwnerId) {
const next = this.members.get(this.key(groupId, nextOwnerId));
if (next && !next.removedAt) next.role = 'owner';
}
const active = await this.listActiveMembers(groupId);
g.memberCount = active.length;
g.senderKeyEpoch += 1;
if (active.length === 0) g.deletedAt = now;
return { group: { id: g.id, createdBy: g.createdBy, memberCount: g.memberCount, senderKeyEpoch: g.senderKeyEpoch, disappearingSeconds: g.disappearingSeconds } };
}
async setMemberRole(groupId: string, targetUserId: string, role: GroupRole) {
const m = this.members.get(this.key(groupId, targetUserId));
if (!m || m.removedAt) return null;
m.role = role;
return { ...m };
}
async transferOwnership(groupId: string, oldOwnerId: string, newOwnerId: string) {
const oldM = this.members.get(this.key(groupId, oldOwnerId));
const newM = this.members.get(this.key(groupId, newOwnerId));
if (!oldM || oldM.removedAt || !newM || newM.removedAt) return false;
oldM.role = 'admin';
newM.role = 'owner';
return true;
}
}

/** Phase 10b */
export class MemoryBlockStore implements BlockStore {
  readonly blocks = new Map<string, Date>(); // "blocker:blocked"
  async add(blocker: string, blocked: string, now: Date) {
    const key = `${blocker}:${blocked}`;
    if (this.blocks.has(key)) return { created: false };
    this.blocks.set(key, now);
    return { created: true };
  }
  async remove(blocker: string, blocked: string) {
    return this.blocks.delete(`${blocker}:${blocked}`);
  }
  async list(blocker: string) {
    return [...this.blocks.entries()]
      .filter(([k]) => k.startsWith(`${blocker}:`))
      .map(([k, createdAt]) => ({ userId: k.slice(blocker.length + 1), createdAt }))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }
}

export class MemoryReportStore implements ReportStore {
  readonly reports: Array<NewReport & { id: string }> = [];
  async create(r: NewReport) {
    const id = String(this.reports.length + 1).padStart(24, '0');
    this.reports.push({ ...r, id });
    return { id };
  }
}
