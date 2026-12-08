/** Where an encrypted media blob is uploaded for (PROTOCOL.md section 8): one peer, or a group. */
export type MediaTarget = { peerUserId: string } | { groupId: string };

/** Local conversation ids of groups look like `g:<groupId>`; 1:1 chats use the peer's user id. */
export function isGroupConversationId(conversationId: string): boolean {
  return conversationId.startsWith('g:');
}

/** In a group chat the stored `peerUserId` is the group id, so the conversation id decides which target applies. */
export function mediaTargetFor(conversationId: string, peerUserId: string): MediaTarget {
  return isGroupConversationId(conversationId) ? { groupId: conversationId.slice(2) } : { peerUserId };
}

/**
 * Query string of `POST /api/media/upload`: exactly one of `peerId` / `groupId`, plus `expiresInSeconds` when the chat
 * has a disappearing timer, so the server removes the blob together with the message (PROTOCOL.md section 8).
 */
export function mediaUploadQuery(target: MediaTarget, expiresInSeconds?: number): string {
  const base = 'groupId' in target ? `groupId=${encodeURIComponent(target.groupId)}` : `peerId=${encodeURIComponent(target.peerUserId)}`;
  return expiresInSeconds !== undefined && expiresInSeconds > 0 ? `${base}&expiresInSeconds=${Math.floor(expiresInSeconds)}` : base;
}
