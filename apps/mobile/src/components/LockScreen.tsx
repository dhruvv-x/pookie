import { Alert, StyleSheet, View } from 'react-native';
import { useAuthStore } from '../store/authStore';
import { spacing } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';
import { AppText } from './AppText';
import { Button } from './Button';

interface Props {
  /** Show the Unlock / Log out buttons. False = plain cover (app switcher snapshot, loading). */
  interactive: boolean;
  busy: boolean;
  onUnlock: () => void;
}

/** Opaque full-screen cover. Renders no chat data. */
export function LockScreen({ interactive, busy, onUnlock }: Props) {
  const { colors } = useTheme();
  const logout = useAuthStore((s) => s.logout);

  function confirmLogout() {
    Alert.alert(
      'Log out of this device?',
      'Use this only if you cannot unlock. Your encryption keys and messages on this phone will be deleted.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Log out',
          style: 'destructive',
          onPress: () => {
            void logout();
          },
        },
      ],
    );
  }

  return (
    <View style={[styles.cover, { backgroundColor: colors.background }]} accessibilityViewIsModal>
      {interactive ? (
        <View style={styles.box}>
          <AppText variant="title">POOKIE is locked</AppText>
          <AppText muted>Use your fingerprint, face or phone screen lock to continue.</AppText>
          <Button title="Unlock" onPress={onUnlock} loading={busy} />
          <Button title="Log out" variant="danger" onPress={confirmLogout} disabled={busy} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  cover: { ...StyleSheet.absoluteFillObject, justifyContent: 'center', padding: spacing.xl, zIndex: 1000, elevation: 1000 },
  box: { gap: spacing.md },
});
