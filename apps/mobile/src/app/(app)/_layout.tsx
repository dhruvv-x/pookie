import { Stack } from 'expo-router';
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { authService } from '../../services';
import { fonts } from '../../theme/tokens';
import { useTheme } from '../../theme/useTheme';

export default function AppLayout() {
  const { colors } = useTheme();

  // Coming back to the app: ask the server who we are. If this device was logged out meanwhile,
  // the session ends right here and the login screen appears.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') authService.refreshMe().catch(() => undefined);
    });
    return () => sub.remove();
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
    </Stack>
  );
}
