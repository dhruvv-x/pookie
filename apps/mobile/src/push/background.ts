/**
 * Side-effect module: MUST be imported once at the top of the root layout so that it also runs when Android starts
 * the JS engine headless just to handle a data-only push. Defines the wake-up task, the foreground behaviour and
 * the hook that turns a newly stored message into the generic notification.
 */
import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import { chatService } from '../services';
import { WAKE_TASK } from './policy';
import { showGenericNotification } from './pushService';

Notifications.setNotificationHandler({
  handleNotification: async (n) => {
    // Our own generic notification has a title and is shown. A data-only wake-up has none and stays invisible.
    const visible = Boolean(n.request.content.title);
    return { shouldShowBanner: visible, shouldShowList: visible, shouldPlaySound: false, shouldSetBadge: false };
  },
});

// Push arrived while the app is in the foreground: the socket is normally live, still make sure we are in sync.
Notifications.addNotificationReceivedListener(() => {
  void chatService.wakeAndSync();
});

TaskManager.defineTask(WAKE_TASK, async () => {
  try {
    await chatService.wakeAndSync();
  } catch {
    // best effort; the next app start syncs again
  }
});

chatService.setIncomingHook(() => {
  void showGenericNotification();
});
