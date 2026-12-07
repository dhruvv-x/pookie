import { describe, expect, it } from 'vitest';
import { ANDROID_CHANNEL_ID, GENERIC_NOTIFICATION, NOTIFICATION_ID, shouldNotify } from './policy';
import type { NotifyInput } from './policy';

const base: NotifyInput = { isMine: false, isNew: true, muted: false, isOpenChat: false, appActive: false };

describe('shouldNotify', () => {
  it('notifies for a new message from someone else in a closed, unmuted chat', () => {
    expect(shouldNotify(base)).toBe(true);
    expect(shouldNotify({ ...base, appActive: true })).toBe(true); // foreground but on another screen
  });

  it('is silent for muted chats', () => {
    expect(shouldNotify({ ...base, muted: true })).toBe(false);
  });

  it('is silent while that chat is open AND the app is visible', () => {
    expect(shouldNotify({ ...base, isOpenChat: true, appActive: true })).toBe(false);
  });

  it('still notifies when the chat screen is mounted but the app is in the background', () => {
    expect(shouldNotify({ ...base, isOpenChat: true, appActive: false })).toBe(true);
  });

  it('is silent for my own messages (from my other devices) and for duplicates', () => {
    expect(shouldNotify({ ...base, isMine: true })).toBe(false);
    expect(shouldNotify({ ...base, isNew: false })).toBe(false);
  });
});

describe('generic notification content', () => {
  it('never carries a sender, text or conversation', () => {
    expect(GENERIC_NOTIFICATION).toEqual({ title: 'POOKIE', body: 'New encrypted message' });
    expect(NOTIFICATION_ID).toBe('pookie-new-message');
    expect(ANDROID_CHANNEL_ID).toBe('messages');
  });
});
