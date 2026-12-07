/**
 * When does an incoming message produce the generic local notification? (PROTOCOL.md section 10)
 * Pure function so it can be unit tested without React Native.
 */
export interface NotifyInput {
  /** a message I sent from another device */
  isMine: boolean;
  /** false when the message was already stored (sync overlap / duplicate delivery) */
  isNew: boolean;
  /** conversation muted locally */
  muted: boolean;
  /** this conversation is the open chat screen */
  isOpenChat: boolean;
  /** the app is in the foreground (AppState === 'active') */
  appActive: boolean;
}

export function shouldNotify(i: NotifyInput): boolean {
  if (i.isMine || !i.isNew || i.muted) return false;
  // Only a chat that is open AND visible counts as "actively open".
  if (i.isOpenChat && i.appActive) return false;
  return true;
}

/** The ONLY text ever shown: generic on purpose, the lock screen must not reveal sender or content. */
export const GENERIC_NOTIFICATION = { title: 'POOKIE', body: 'New encrypted message' } as const;
/** Same identifier every time: a new generic notification replaces the old one instead of stacking. */
export const NOTIFICATION_ID = 'pookie-new-message';
export const ANDROID_CHANNEL_ID = 'messages';
/** Name of the background task that handles data-only pushes. */
export const WAKE_TASK = 'POOKIE_WAKE_SYNC';
