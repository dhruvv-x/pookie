import { useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { FlatList, Pressable, StyleSheet, View } from 'react-native';
import { AppText } from '../../components/AppText';
import { EmptyState } from '../../components/EmptyState';
import type { StarredRow } from '../../db/database';
import { formatLastSeen } from '../../lib/time';
import { chatService, localDb } from '../../services';
import { spacing } from '../../theme/tokens';
import { useTheme } from '../../theme/useTheme';

/** Messages starred on this device. Stars are local only and are never sent to the server or to the peer. */
export default function StarredScreen() {
  const { colors } = useTheme();
  const router = useRouter();
  const [rows, setRows] = useState<StarredRow[]>([]);

  const reload = useCallback(() => {
    void localDb.listStarred().then(setRows);
  }, []);

  useEffect(() => {
    reload();
    return chatService.subscribe(reload);
  }, [reload]);

  if (rows.length === 0) {
    return <EmptyState title="No starred messages" body="Long-press a message and choose Star to find it here later." />;
  }

  return (
    <FlatList
      data={rows}
      keyExtractor={(r) => r.clientId}
      contentContainerStyle={styles.list}
      renderItem={({ item }) => (
        <Pressable
          onPress={() => router.push(`/chat/${encodeURIComponent(item.conversationId)}`)}
          style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}
        >
          <View style={styles.top}>
            <AppText variant="label">{item.isMine === 1 ? `You → ${item.peerName}` : item.peerName}</AppText>
            <AppText variant="caption" muted>
              {formatLastSeen(item.createdAt)}
            </AppText>
          </View>
          <AppText numberOfLines={4}>{item.text}</AppText>
        </Pressable>
      )}
    />
  );
}

const styles = StyleSheet.create({
  list: { padding: spacing.lg, gap: spacing.sm },
  card: { borderWidth: 1, borderRadius: 12, padding: spacing.md, gap: 4 },
  top: { flexDirection: 'row', justifyContent: 'space-between' },
});
