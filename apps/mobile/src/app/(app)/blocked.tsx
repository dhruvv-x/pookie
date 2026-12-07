import { useCallback, useEffect, useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import type { BlockedUser } from '@pookie/shared';
import { AppText } from '../../components/AppText';
import { Button } from '../../components/Button';
import { EmptyState } from '../../components/EmptyState';
import { Screen } from '../../components/Screen';
import { describeError } from '../../lib/errorMessages';
import { formatLastSeen } from '../../lib/time';
import { chatService } from '../../services';
import { radius, spacing } from '../../theme/tokens';
import { useTheme } from '../../theme/useTheme';

export default function BlockedScreen() {
  const { colors } = useTheme();
  const [users, setUsers] = useState<BlockedUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      setUsers(await chatService.listBlockedUsers());
    } catch (err) {
      setError(describeError(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const unblock = (u: BlockedUser) => {
    Alert.alert(`Unblock ${u.displayName}?`, 'They can message you again. Messages sent while blocked are not delivered later.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Unblock',
        onPress: () => {
          void (async () => {
            setBusyId(u.id);
            try {
              await chatService.unblockUser(u.id);
              setUsers((list) => (list ? list.filter((x) => x.id !== u.id) : list));
            } catch (err) {
              Alert.alert('Could not unblock', describeError(err));
            } finally {
              setBusyId(null);
            }
          })();
        },
      },
    ]);
  };

  return (
    <Screen edges={['bottom']}>
      {error ? (
        <View style={styles.list}>
          <AppText danger>{error}</AppText>
          <Button title="Try again" variant="secondary" onPress={() => void load()} />
        </View>
      ) : users === null ? (
        <AppText muted>Loading…</AppText>
      ) : users.length === 0 ? (
        <EmptyState title="No blocked contacts" body="People you block can't send you messages. You can block someone from the menu in their chat." />
      ) : (
        <View style={styles.list}>
          {users.map((u) => (
            <View key={u.id} style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <View style={styles.flex}>
                <AppText variant="label">{u.displayName}</AppText>
                <AppText variant="caption" muted>
                  Blocked {formatLastSeen(u.blockedAt)}
                </AppText>
              </View>
              <Button title="Unblock" variant="secondary" onPress={() => unblock(u)} loading={busyId === u.id} />
            </View>
          ))}
        </View>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  list: { gap: spacing.md },
  card: { borderWidth: 1, borderRadius: radius.lg, padding: spacing.lg, flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  flex: { flex: 1, gap: 2 },
});
