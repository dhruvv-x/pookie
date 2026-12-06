/** Deterministic id for a 1:1 chat: both users compute the same value. */
export function directConversationId(userA: string, userB: string): string {
  const [a, b] = userA < userB ? [userA, userB] : [userB, userA];
  return `d:${a}:${b}`;
}

export function groupConversationId(groupId: string): string {
  return `g:${groupId}`;
}
