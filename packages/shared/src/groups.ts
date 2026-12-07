import { z } from 'zod';
import { GROUP_ROLES, LIMITS } from './constants';
import type { GroupRole } from './constants';
import { base64Schema, ed25519SignatureSchema, objectIdSchema } from './schemas';

/**
 * Group contracts for Phase 8 (docs/PROTOCOL.md section 19).
 * Pure data + pure functions only: no I/O, no crypto.
 */

/** A 32-byte chain key in base64 (44 characters with padding). */
export const chainKeySchema = base64Schema.refine((s) => s.length === 44, 'expected 32 bytes');

/**
 * 1:1 `control` message: a member device tells another device its sender-key chain key.
 * These two types are NOT part of `payloadSchema`: they must never appear inside a group ciphertext.
 */
export const skdPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('skd'),
  groupId: objectIdSchema,
  epoch: z.number().int().min(0),
  chainIndex: z.number().int().min(0),
  chainKey: chainKeySchema,
  signature: ed25519SignatureSchema,
});
export type SkdPayload = z.infer<typeof skdPayloadSchema>;

/** 1:1 `control` message from an owner/admin: the group's (end-to-end encrypted) name and description. */
export const groupInfoPayloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('groupinfo'),
  groupId: objectIdSchema,
  name: z.string().trim().min(1).max(LIMITS.maxGroupNameLength),
  description: z.string().trim().max(LIMITS.maxGroupDescriptionLength).optional(),
  /** increases on every change; the highest version wins */
  version: z.number().int().min(0),
});
export type GroupInfoPayload = z.infer<typeof groupInfoPayloadSchema>;

export const groupSignalSchema = z.discriminatedUnion('type', [skdPayloadSchema, groupInfoPayloadSchema]);
export type GroupSignal = z.infer<typeof groupSignalSchema>;

// ---- REST bodies (server: Phase 8b) ----

export const createGroupSchema = z.object({
  memberIds: z.array(objectIdSchema).min(1).max(LIMITS.maxGroupMembers - 1),
});
export type CreateGroupRequest = z.infer<typeof createGroupSchema>;

export const addGroupMembersSchema = z.object({
  userIds: z.array(objectIdSchema).min(1).max(LIMITS.maxGroupMembers - 1),
});
export type AddGroupMembersRequest = z.infer<typeof addGroupMembersSchema>;

export const setGroupRoleSchema = z.object({ role: z.enum(GROUP_ROLES) });
export type SetGroupRoleRequest = z.infer<typeof setGroupRoleSchema>;

export interface GroupMemberInfo {
  userId: string;
  role: GroupRole;
  joinedAt: string;
}

export interface GroupSummary {
  id: string;
  /** the caller's role */
  role: GroupRole;
  senderKeyEpoch: number;
  memberCount: number;
  members: GroupMemberInfo[];
}

// ---- canonical strings (signed / authenticated data) ----
// All fields are base64, hex, uuid or integers, so none can contain a newline: the encoding is unambiguous.

export interface GroupMessageRef {
  groupId: string;
  epoch: number;
  index: number;
  senderDeviceId: string;
}

/** Associated data of the XChaCha20-Poly1305 group message encryption. */
export function groupAdString(m: GroupMessageRef & { clientId: string }): string {
  return ['pookie-v1-gad', m.groupId, m.epoch, m.index, m.senderDeviceId, m.clientId].join('\n');
}

/** What the sender device signs for a group message (strings exactly as on the wire). */
export function groupMessageSignedString(m: GroupMessageRef & { nonce: string; ciphertext: string }): string {
  return ['pookie-v1-gmsg', m.groupId, m.epoch, m.index, m.senderDeviceId, m.nonce, m.ciphertext].join('\n');
}

/** What the sender device signs for an `skd`. */
export function skdSignedString(m: {
  groupId: string;
  epoch: number;
  chainIndex: number;
  senderDeviceId: string;
  chainKey: string;
}): string {
  return ['pookie-v1-skd', m.groupId, m.epoch, m.chainIndex, m.senderDeviceId, m.chainKey].join('\n');
}

// ---- role rules (used by the server for what it enforces, and by receivers for what it cannot read) ----

const RANK: Record<GroupRole, number> = { owner: 3, admin: 2, member: 1 };

export const isGroupAdmin = (role: GroupRole): boolean => RANK[role] >= RANK.admin;

export function canAddMembers(actor: GroupRole): boolean {
  return isGroupAdmin(actor);
}

/** Removing someone else. Leaving yourself is always allowed (see `canLeave`). */
export function canRemoveMember(actor: GroupRole, target: GroupRole): boolean {
  if (actor === 'owner') return target !== 'owner';
  if (actor === 'admin') return target === 'member';
  return false;
}

export function canLeave(): boolean {
  return true;
}

/** Only the owner changes roles. The owner's own role changes only through a transfer. */
export function canChangeRole(actor: GroupRole, target: GroupRole, newRole: GroupRole): boolean {
  if (actor !== 'owner') return false;
  if (target === 'owner' || newRole === 'owner') return false;
  return target !== newRole;
}

export function canTransferOwnership(actor: GroupRole, target: GroupRole): boolean {
  return actor === 'owner' && target !== 'owner';
}

export function canSetGroupInfo(actor: GroupRole): boolean {
  return isGroupAdmin(actor);
}

export function canSetGroupTimer(actor: GroupRole): boolean {
  return isGroupAdmin(actor);
}

export interface OwnerCandidate {
  userId: string;
  role: GroupRole;
  /** ISO date */
  joinedAt: string;
}

/**
 * When the owner leaves: the longest-serving admin becomes owner, otherwise the longest-serving member.
 * `members` must not include the leaving owner. Returns null for an empty group.
 */
export function nextOwnerOnLeave(members: readonly OwnerCandidate[]): string | null {
  const pick = (role: GroupRole): OwnerCandidate | undefined =>
    members
      .filter((m) => m.role === role)
      .sort((a, b) => (a.joinedAt < b.joinedAt ? -1 : a.joinedAt > b.joinedAt ? 1 : a.userId < b.userId ? -1 : 1))[0];
  return (pick('admin') ?? pick('member'))?.userId ?? null;
}
