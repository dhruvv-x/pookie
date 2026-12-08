import { Stack } from 'expo-router';
import { useEffect } from 'react';
import { AppState, View } from 'react-native';
import { LockScreen } from '../../components/LockScreen';
import { useAppLock } from '../../lock/useAppLock';
import { appLock, authService, chatService, pushService } from '../../services';
import { fonts } from '../../theme/tokens';
import { useTheme } from '../../theme/useTheme';

export default function AppLayout() {
  const { colors } = useTheme();
  const lock = useAppLock(appLock);

  // App lock (Phase 10c): read the saved setting once; a lock that is on starts locked.
  useEffect(() => {
    void appLock.load();
  }, []);

  // Every foreground/background change goes to the lock (it decides whether the timeout has passed).
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => appLock.onAppState(state));
    return () => sub.remove();
  }, []);

  // Prompt once per lock (cold start or return from the background). A cancelled prompt leaves the Unlock button.
  useEffect(() => {
    if (lock.locked && lock.lockEpoch > 0) void appLock.unlock();
  }, [lock.lockEpoch]);

  // Coming back to the app: ask the server who we are. If this device was logged out meanwhile,
  // the session ends right here and the login screen appears.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        authService.refreshMe().catch(() => undefined);
        // Back in the foreground: reconnect if the OS dropped the socket, then catch up.
        void chatService.connect().then(() => chatService.syncNow());
      }
    });
    return () => sub.remove();
  }, []);

  // Signed in: go online, and (re)register this device for data-only wake-up pushes (Phase 6).
  useEffect(() => {
    void chatService.connect();
    void pushService.register();
  }, []);

  // The chats stay mounted (navigation state and sockets survive) but are fully covered until unlocked.
  const hidden = !lock.loaded || lock.locked || lock.covered;

  return (
    <View style={{ flex: 1 }}>
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: colors.background },
          headerTintColor: colors.text,
          headerTitleStyle: { fontFamily: fonts.semibold },
          headerShadowVisible: false,
          contentStyle: { backgroundColor: colors.background },
        }}
      >
        <Stack.Screen name="index" options={{ headerShown: false }} />
        <Stack.Screen name="settings" options={{ title: 'Settings' }} />
        <Stack.Screen name="starred" options={{ title: 'Starred messages' }} />
        <Stack.Screen name="verify/[id]" options={{ title: 'Verify safety number' }} />
        <Stack.Screen name="blocked" options={{ title: 'Blocked contacts' }} />
        <Stack.Screen name="scheduled" options={{ title: 'Scheduled messages' }} />
      </Stack>
      {hidden ? (
        <LockScreen interactive={lock.loaded && lock.locked} busy={lock.authenticating} onUnlock={() => void appLock.unlock()} />
      ) : null}
    </View>
  );
}
