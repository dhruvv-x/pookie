import Constants from 'expo-constants';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import type { ApiClient } from '../api/client';
import { ANDROID_CHANNEL_ID, GENERIC_NOTIFICATION, NOTIFICATION_ID, WAKE_TASK } from './policy';

export type PushRegistration = 'registered' | 'denied' | 'unsupported' | 'failed';

async function ensureAndroidChannel(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync(ANDROID_CHANNEL_ID, {
    name: 'Messages',
    importance: Notifications.AndroidImportance.HIGH,
    // The generic text is all there is to show; keep it private on the lock screen too.
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
  });
}

/** Local, content-free notification. Safe to call from the headless background task. */
export async function showGenericNotification(): Promise<void> {
  try {
    await ensureAndroidChannel();
    await Notifications.scheduleNotificationAsync({
      identifier: NOTIFICATION_ID,
      content: { title: GENERIC_NOTIFICATION.title, body: GENERIC_NOTIFICATION.body },
      trigger: Platform.OS === 'android' ? { channelId: ANDROID_CHANNEL_ID } : null,
    });
  } catch {
    // No permission or no notification support: the message is stored anyway.
  }
}

/** Registers this device for data-only wake-up pushes and tells the server its Expo push token. */
export class PushService {
  constructor(private readonly api: ApiClient) {}

  async register(): Promise<PushRegistration> {
    try {
      if (!Device.isDevice) return 'unsupported'; // simulators / emulators without Play services have no token
      await ensureAndroidChannel();

      let { status } = await Notifications.getPermissionsAsync();
      if (status !== 'granted') ({ status } = await Notifications.requestPermissionsAsync());
      if (status !== 'granted') {
        // Permission withdrawn: make sure the server stops waking this device.
        await this.api.request('PATCH', '/api/devices/push-token', { token: null }).catch(() => undefined);
        return 'denied';
      }

      const projectId =
        (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId ??
        Constants.easConfig?.projectId;
      const token = (await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined)).data;
      await this.api.request('PATCH', '/api/devices/push-token', { token });
      // Data-only pushes reach this background task even while the app is closed (Android) / suspended (iOS).
      await Notifications.registerTaskAsync(WAKE_TASK);
      return 'registered';
    } catch {
      return 'failed'; // offline, or no FCM credentials yet: retried on the next app start
    }
  }

  /** Called after logout / session end: nothing from this account should stay on the lock screen. */
  async clearLocalNotifications(): Promise<void> {
    await Notifications.dismissAllNotificationsAsync().catch(() => undefined);
  }
}
