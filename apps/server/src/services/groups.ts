import {
  addGroupMembersSchema,
  canAddMembers,
  canChangeRole,
  canRemoveMember,
  canTransferOwnership,
  createGroupSchema,
  LIMITS,
  nextOwnerOnLeave,
  objectIdSchema,
  setGroupRoleSchema,
} from '@pookie/shared';
import type { GroupSummary } from '@pookie/shared';
import type { Notifier } from '../realtime/notifier';
import type { DeviceStore, GroupMemberRecord, GroupRecord, GroupStore, MessageStore, UserStore } from '../stores/types';
import { badRequest, forbidden, notFound } from '../utils/errors';
import { publicPrekeyOf } from './devices';

export interface GroupDeps {
  groups: GroupStore;
  users: UserStore;
  devices: DeviceStore;
  messages: MessageStore;
  notifier?: Notifier;
  now?: () => Date;
}

const clock = (d: GroupDeps): Date => (d.now ? d.now() : new Date());

function toSummary(group: GroupRecord, role: GroupMemberRecord['role'], members: GroupMemberRecord[]): GroupSummary {
  return {
    id: group.id,
    role,
    senderKeyEpoch: group.senderKeyEpoch,
    memberCount: group.memberCount,
    members: members.map((m) => ({
      userId: m.userId,
      role: m.role,
      joinedAt: m.joinedAt.toISOString(),
    })),
  };
}

function broadcastGroupChange(
  deps: GroupDeps,
  members: GroupMemberRecord[],
  groupId: string,
  epoch: number,
  change: 'created' | 'member_added' | 'member_removed' | 'role_changed' | 'owner_transferred',
): void {
  if (!deps.notifier) return;
  for (const m of members) {
    deps.notifier.groupChanged(m.userId, { groupId, epoch, change });
  }
}

export async function createGroup(deps: GroupDeps, actorId: string, raw: unknown): Promise<GroupSummary> {
  const parsed = createGroupSchema.safeParse(raw);
  if (!parsed.success) throw badRequest('Invalid group payload');

  const candidateIds = Array.from(new Set(parsed.data.memberIds.filter((id) => id !== actorId)));
  if (candidateIds.length === 0) throw badRequest('At least one other member is required');
  if (candidateIds.length + 1 > LIMITS.maxGroupMembers) {
    throw badRequest('Group member limit exceeded');
  }

  const allowedIds: string[] = [];
  for (const uid of candidateIds) {
    const user = await deps.users.findById(uid);
    if (!user) throw notFound('One or more users were not found');
    const [blockedByTarget, blockedByActor] = await Promise.all([
      deps.messages.isBlocked(uid, actorId),
      deps.messages.isBlocked(actorId, uid),
    ]);
    if (!blockedByTarget && !blockedByActor) {
      allowedIds.push(uid);
    }
  }
  if (allowedIds.length === 0) {
    throw badRequest('No eligible members to add');
  }

  const { group, members } = await deps.groups.create(actorId, allowedIds, clock(deps));
  broadcastGroupChange(deps, members, group.id, group.senderKeyEpoch, 'created');
  return toSummary(group, 'owner', members);
}

export async function listMyGroups(deps: GroupDeps, actorId: string): Promise<GroupSummary[]> {
  const groups = await deps.groups.listForUser(actorId);
  const summaries: GroupSummary[] = [];
  for (const g of groups) {
    const members = await deps.groups.listActiveMembers(g.id);
    const me = members.find((m) => m.userId === actorId);
    if (me) summaries.push(toSummary(g, me.role, members));
  }
  return summaries;
}

export async function getGroupSummary(deps: GroupDeps, actorId: string, groupId: string): Promise<GroupSummary> {
  const idParsed = objectIdSchema.safeParse(groupId);
  if (!idParsed.success) throw notFound('Group not found');

  const group = await deps.groups.findById(idParsed.data);
  if (!group) throw notFound('Group not found');

  const members = await deps.groups.listActiveMembers(group.id);
  const me = members.find((m) => m.userId === actorId);
  if (!me) throw forbidden('Not a member of this group');

  return toSummary(group, me.role, members);
}

export async function addGroupMembers(
  deps: GroupDeps,
  actorId: string,
  groupId: string,
  raw: unknown,
): Promise<GroupSummary> {
  const idParsed = objectIdSchema.safeParse(groupId);
  if (!idParsed.success) throw notFound('Group not found');
  const parsed = addGroupMembersSchema.safeParse(raw);
  if (!parsed.success) throw badRequest('Invalid member list');

  const group = await deps.groups.findById(idParsed.data);
  if (!group) throw notFound('Group not found');

  const actor = await deps.groups.findActiveMember(group.id, actorId);
  if (!actor) throw forbidden('Not a member of this group');
  if (!canAddMembers(actor.role)) throw forbidden('Only admins can add members');

  const currentMembers = await deps.groups.listActiveMembers(group.id);
  const existingSet = new Set(currentMembers.map((m) => m.userId));
  const candidates = Array.from(new Set(parsed.data.userIds.filter((uid) => !existingSet.has(uid))));

  if (currentMembers.length + candidates.length > LIMITS.maxGroupMembers) {
    throw badRequest('Group member limit exceeded');
  }

  const eligible: string[] = [];
  for (const uid of candidates) {
    const user = await deps.users.findById(uid);
    if (!user) throw notFound('User not found');
    const [blockedByTarget, blockedByActor] = await Promise.all([
      deps.messages.isBlocked(uid, actorId),
      deps.messages.isBlocked(actorId, uid),
    ]);
    if (!blockedByTarget && !blockedByActor) {
      eligible.push(uid);
    }
  }

  const { group: updated } = await deps.groups.addMembers(group.id, actorId, eligible, clock(deps));
  const members = await deps.groups.listActiveMembers(group.id);
  if (eligible.length > 0) {
    broadcastGroupChange(deps, members, group.id, updated.senderKeyEpoch, 'member_added');
  }
  return toSummary(updated, actor.role, members);
}

export async function removeOrLeaveGroup(
  deps: GroupDeps,
  actorId: string,
  groupId: string,
  targetUserId: string,
): Promise<{ groupId: string; senderKeyEpoch: number; memberCount: number }> {
  const gParsed = objectIdSchema.safeParse(groupId);
  const uParsed = objectIdSchema.safeParse(targetUserId);
  if (!gParsed.success || !uParsed.success) throw notFound('Group or member not found');

  const group = await deps.groups.findById(gParsed.data);
  if (!group) throw notFound('Group not found');

  const members = await deps.groups.listActiveMembers(group.id);
  const actor = members.find((m) => m.userId === actorId);
  if (!actor) throw forbidden('Not a member of this group');

  const target = members.find((m) => m.userId === uParsed.data);
  if (!target) throw notFound('Target is not an active member');

  const isSelf = actorId === uParsed.data;
  if (!isSelf && !canRemoveMember(actor.role, target.role)) {
    throw forbidden('Insufficient role to remove this member');
  }

  let nextOwnerId: string | null = null;
  if (target.role === 'owner') {
    const remaining = members
      .filter((m) => m.userId !== target.userId)
      .map((m) => ({ userId: m.userId, role: m.role, joinedAt: m.joinedAt.toISOString() }));
    nextOwnerId = nextOwnerOnLeave(remaining);
  }

  const { group: updated } = await deps.groups.removeMemberAndBumpEpoch(group.id, target.userId, nextOwnerId, clock(deps));
  const remainingMembers = await deps.groups.listActiveMembers(group.id);
  broadcastGroupChange(deps, remainingMembers, group.id, updated.senderKeyEpoch, 'member_removed');

  return {
    groupId: updated.id,
    senderKeyEpoch: updated.senderKeyEpoch,
    memberCount: updated.memberCount,
  };
}

export async function changeGroupMemberRole(
  deps: GroupDeps,
  actorId: string,
  groupId: string,
  targetUserId: string,
  raw: unknown,
): Promise<GroupSummary> {
  const gParsed = objectIdSchema.safeParse(groupId);
  const uParsed = objectIdSchema.safeParse(targetUserId);
  if (!gParsed.success || !uParsed.success) throw notFound('Group or member not found');
  const parsed = setGroupRoleSchema.safeParse(raw);
  if (!parsed.success) throw badRequest('Invalid role');

  const group = await deps.groups.findById(gParsed.data);
  if (!group) throw notFound('Group not found');

  const members = await deps.groups.listActiveMembers(group.id);
  const actor = members.find((m) => m.userId === actorId);
  if (!actor) throw forbidden('Not a member of this group');

  const target = members.find((m) => m.userId === uParsed.data);
  if (!target) throw notFound('Target is not an active member');

  if (!canChangeRole(actor.role, target.role, parsed.data.role)) {
    throw forbidden('Only owner can promote or demote admins');
  }

  await deps.groups.setMemberRole(group.id, target.userId, parsed.data.role);
  const updatedMembers = await deps.groups.listActiveMembers(group.id);
  broadcastGroupChange(deps, updatedMembers, group.id, group.senderKeyEpoch, 'role_changed');
  return toSummary(group, actor.role, updatedMembers);
}

export async function transferGroupOwnership(
  deps: GroupDeps,
  actorId: string,
  groupId: string,
  raw: unknown,
): Promise<GroupSummary> {
  const gParsed = objectIdSchema.safeParse(groupId);
  if (!gParsed.success) throw notFound('Group not found');
  const userId = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['userId'] : undefined;
  const uParsed = objectIdSchema.safeParse(userId);
  if (!uParsed.success) throw badRequest('Invalid userId');

  const group = await deps.groups.findById(gParsed.data);
  if (!group) throw notFound('Group not found');

  const members = await deps.groups.listActiveMembers(group.id);
  const actor = members.find((m) => m.userId === actorId);
  if (!actor) throw forbidden('Not a member of this group');

  const target = members.find((m) => m.userId === uParsed.data);
  if (!target) throw notFound('Target is not an active member');

  if (!canTransferOwnership(actor.role, target.role)) {
    throw forbidden('Only owner can transfer ownership');
  }

  await deps.groups.transferOwnership(group.id, actor.userId, target.userId);
  const updatedMembers = await deps.groups.listActiveMembers(group.id);
broadcastGroupChange(deps, updatedMembers, group.id, group.senderKeyEpoch, 'owner_transferred');
return toSummary(group, 'admin', updatedMembers);
}
export interface GroupDeviceItem { userId: string; deviceId: string; identityKey: string; signingKey: string; identityKeySignature: string; signedPrekey?: { id: number; publicKey: string; signature: string }; }

export async function listGroupDevices(
  deps: GroupDeps,
  actorId: string,
  groupId: string,
): Promise<GroupDeviceItem[]> {
  const gParsed = objectIdSchema.safeParse(groupId);
  if (!gParsed.success) throw notFound('Group not found');

  const group = await deps.groups.findById(gParsed.data);
  if (!group) throw notFound('Group not found');

  const members = await deps.groups.listActiveMembers(group.id);
  if (!members.some((m) => m.userId === actorId)) throw forbidden('Not a member of this group');

  const out: GroupDeviceItem[] = [];
for (const m of members) {
const devs = await deps.devices.listActive(m.userId);
for (const d of devs) {
out.push({
userId: m.userId,
deviceId: d.deviceId,
identityKey: d.identityKey,
signingKey: d.signingKey,
identityKeySignature: d.identityKeySignature,
...publicPrekeyOf(d),
});
}
}
return out;
}
