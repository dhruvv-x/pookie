import { useEffect, useState } from 'react';
import { FlatList, Modal, Pressable, StyleSheet, View } from 'react-native';
import type { ConversationRow } from '../db/database';
import { localDb } from '../services';
import { radius, spacing } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';
import { AppText } from './AppText';

interface Props {
  visible: boolean;
  onPick: (conv: ConversationRow) => void;
  onClose: () => void;
}

/** Choose the chat a message is forwarded to (local chats only: the server never learns about forwards). */
export function ForwardPicker({ visible, onPick, onClose }: Props) {
  const { colors } = useTheme();
  const [chats, setChats] = useState<ConversationRow[]>([]);

  useEffect(() => {
    if (!visible) return;
    void Promise.all([localDb.listConversations(false), localDb.listConversations(true)]).then(([a, b]) => setChats([...a, ...b]));
  }, [visible]);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={[styles.sheet, { backgroundColor: colors.background, borderColor: colors.border }]}>
          <View style={styles.header}>
            <AppText variant="title">Forward to...</AppText>
            <Pressable onPress={onClose}>
              <AppText variant="label" style={{ color: colors.accent }}>
                Cancel
              </AppText>
            </Pressable>
          </View>
          <FlatList
            data={chats}
            keyExtractor={(c) => c.id}
            ListEmptyComponent={
              <AppText muted style={styles.empty}>
                No chats yet.
              </AppText>
            }
            renderItem={({ item }) => (
              <Pressable onPress={() => onPick(item)} style={[styles.row, { borderBottomColor: colors.border }]}>
                <AppText variant="label">{item.peerName}</AppText>
                {item.peerEmail ? (
                  <AppText variant="caption" muted>
                    {item.peerEmail}
                  </AppText>
                ) : null}
              </Pressable>
            )}
          />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' },
  sheet: { maxHeight: '75%', borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg, borderWidth: 1 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: spacing.lg },
  row: { paddingVertical: 14, paddingHorizontal: spacing.lg, borderBottomWidth: StyleSheet.hairlineWidth },
  empty: { padding: spacing.xl, textAlign: 'center' },
});
