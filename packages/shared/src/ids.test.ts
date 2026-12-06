import { describe, expect, it } from 'vitest';
import { directConversationId, groupConversationId } from './ids';

describe('conversation ids', () => {
  it('is symmetric for direct chats', () => {
    expect(directConversationId('b', 'a')).toBe(directConversationId('a', 'b'));
    expect(directConversationId('a', 'b')).toBe('d:a:b');
  });
  it('prefixes group chats', () => {
    expect(groupConversationId('xyz')).toBe('g:xyz');
  });
});
