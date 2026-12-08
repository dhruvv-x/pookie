import { describe, expect, it } from 'vitest';
import { isGroupConversationId, mediaTargetFor, mediaUploadQuery } from './mediaTarget';

describe('mediaTarget', () => {
  it('recognises group conversation ids', () => {
    expect(isGroupConversationId('g:abc123')).toBe(true);
    expect(isGroupConversationId('abc123')).toBe(false);
  });

  it('a 1:1 chat uploads for the peer', () => {
    const t = mediaTargetFor('64b000000000000000000001', '64b000000000000000000001');
    expect(t).toEqual({ peerUserId: '64b000000000000000000001' });
    expect(mediaUploadQuery(t)).toBe('peerId=64b000000000000000000001');
  });

  it('a group chat uploads for the group id taken from the conversation id', () => {
    const t = mediaTargetFor('g:64b0000000000000000000aa', '64b0000000000000000000aa');
    expect(t).toEqual({ groupId: '64b0000000000000000000aa' });
    expect(mediaUploadQuery(t)).toBe('groupId=64b0000000000000000000aa');
  });

  it('the query has exactly one of peerId / groupId', () => {
    expect(mediaUploadQuery({ groupId: 'x' })).not.toContain('peerId');
    expect(mediaUploadQuery({ peerUserId: 'x' })).not.toContain('groupId');
  });

  it('adds the chat timer when there is one', () => {
    expect(mediaUploadQuery({ groupId: 'x' }, 86400)).toBe('groupId=x&expiresInSeconds=86400');
    expect(mediaUploadQuery({ peerUserId: 'x' }, 604800)).toBe('peerId=x&expiresInSeconds=604800');
  });

  it('leaves the timer out when it is off or missing', () => {
    expect(mediaUploadQuery({ peerUserId: 'x' })).toBe('peerId=x');
    expect(mediaUploadQuery({ peerUserId: 'x' }, 0)).toBe('peerId=x');
    expect(mediaUploadQuery({ peerUserId: 'x' }, undefined)).toBe('peerId=x');
  });

  it('escapes the id', () => {
    expect(mediaUploadQuery({ groupId: 'a&b=c' })).toBe('groupId=a%26b%3Dc');
  });
});
