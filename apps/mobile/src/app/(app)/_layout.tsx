import { Stack } from 'expo-router';
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { authService, chatService, pushService } from '../../services';
import { fonts } from '../../theme/tokens';
import { useTheme } from '../../theme/useTheme';

export default function AppLayout() {
  const { colors } = useTheme();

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

  return (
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
    </Stack>
  );
}
