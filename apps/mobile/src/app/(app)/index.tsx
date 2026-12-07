import { useRouter } from 'expo-router';
import { StyleSheet, View } from 'react-native';
import { AppText } from '../../components/AppText';
import { Button } from '../../components/Button';
import { EmptyState } from '../../components/EmptyState';
import { Screen } from '../../components/Screen';
import { useAuthStore } from '../../store/authStore';

export default function HomeScreen() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);

  return (
    <Screen>
      <View style={styles.bar}>
        <View>
          <AppText variant="headline">Pookie</AppText>
          {user ? (
            <AppText variant="caption" muted>
              Signed in as {user.displayName}
            </AppText>
          ) : null}
        </View>
        <Button title="Settings" variant="secondary" onPress={() => router.push('/settings')} />
      </View>
      <View style={styles.center}>
        <EmptyState
          title="No chats yet"
          body="Login works and this phone has its own encryption keys. Messaging arrives in the next phases."
        />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  center: { flex: 1, justifyContent: 'center' },
});
