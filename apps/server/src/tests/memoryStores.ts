import { randomUUID } from 'node:crypto';
import { AppError } from '../utils/errors';
import type {
  DeviceFields,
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
