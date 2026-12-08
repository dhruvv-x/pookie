import type { GroupStore, UserStore } from '../stores/types';
import { badRequest, notFound } from '../utils/errors';

export interface MediaAccessDoc {
  allowedUsers: unknown[];
  group?: unknown;
}

export interface MediaUploadPlan {
  allowedUsers: string[];
  group?: string;
}

/**
 * Who may fetch an encrypted blob (PROTOCOL.md section 8). Direct media: the uploader and the chosen peer.
 * Group media: the uploader plus every CURRENT active member of the group, checked at download time, so a member
 * who was removed loses access at once.
 */
export async function canAccessMedia(doc: MediaAccessDoc, userId: string, groups: Pick<GroupStore, 'findActiveMember'>): Promise<boolean> {
  if (doc.allowedUsers.some((u) => String(u) === userId)) return true;
  if (!doc.group) return false;
  return (await groups.findActiveMember(String(doc.group), userId)) !== null;
}

/**
 * Validates the target of an upload and decides who gets access. The ids must already be valid object ids
 * (the route checks that). Exactly one of `peerId` / `groupId` is required.
 */
export async function planMediaUpload(params: {
  userId: string;
  peerId?: string | undefined;
  groupId?: string | undefined;
  groups: Pick<GroupStore, 'findActiveMember'>;
  users: Pick<UserStore, 'findById'>;
}): Promise<MediaUploadPlan> {
  const { userId, peerId, groupId } = params;
  if (peerId && groupId) throw badRequest('Give either peerId or groupId, not both');
  if (groupId) {
    // 404 (not 403) for non-members so group ids cannot be probed
    if (!(await params.groups.findActiveMember(groupId, userId))) throw notFound('Group not found');
    return { allowedUsers: [userId], group: groupId };
  }
  if (!peerId) throw badRequest('peerId or groupId is required');
  if (peerId !== userId && !(await params.users.findById(peerId))) throw notFound('Recipient not found');
  return { allowedUsers: peerId === userId ? [userId] : [userId, peerId] };
}
