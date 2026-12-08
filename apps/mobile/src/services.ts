import { Platform } from 'react-native';
import * as Device from 'expo-device';
import type { TokenPair } from '@pookie/shared';
import { ApiClient } from './api/client';
import { createHttp } from './api/http';
import { AuthService } from './auth/authService';
import { DeviceIdentityStore } from './auth/deviceIdentityStore';
import { SessionManager } from './auth/session';
import { getSodium } from './auth/sodium';
import { LocalDatabase } from './db/database';
import { AppLockController } from './lock/appLock';
import { biometricPlatform } from './lock/biometrics';
import { config } from './lib/config';
import { PushService } from './push/pushService';
import { createSecureKeyValueStore } from './lib/secureStore';
import { ChatService, type PrivacySettings } from './realtime/socket';
import { wipeStickerFiles } from './stickers/stickerStore';
export type { PrivacySettings };

const kv = createSecureKeyValueStore();
const http = createHttp({ baseUrl: config.apiUrl });

const session = new SessionManager({
  store: kv,
  refreshRequest: async (refreshToken) =>
    (await http<{ tokens: TokenPair }>({ method: 'POST', path: '/api/auth/refresh', body: { refreshToken } })).tokens,
});

const api = new ApiClient(http, session);
const identity = new DeviceIdentityStore(kv, getSodium);

export const localDb = new LocalDatabase(kv);
export const chatService = new ChatService(session, identity, api, localDb);
export const pushService = new PushService(api);
export const appLock = new AppLockController(kv, biometricPlatform);

export const authService = new AuthService({
  http,
  api,
  session,
  identity,
  deviceInfo: () => ({
    name: (Device.modelName ?? Device.deviceName ?? (Platform.OS === 'ios' ? 'iPhone' : 'Android phone')).slice(0, 60),
    platform: Platform.OS === 'ios' ? 'ios' : 'android',
  }),
});

authService.onSignedOut(() => {
  chatService.disconnect();
  void pushService.clearLocalNotifications();
  chatService.resetBlockedCache();
  void localDb.clearAll();
  wipeStickerFiles();
  void appLock.reset();
});
