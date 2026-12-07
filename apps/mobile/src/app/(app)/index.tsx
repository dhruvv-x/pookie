import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Alert, FlatList, Pressable, StyleSheet, View } from 'react-native';
import { AppText } from '../../components/AppText';
import { Button } from '../../components/Button';
import { EmptyState } from '../../components/EmptyState';
import { Screen } from '../../components/Screen';
import { TextField } from '../../components/TextField';
import type { ConversationRow } from '../../db/database';
import { describeError } from '../../lib/errorMessages';
import { chatService, localDb } from '../../services';
import { useAuthStore } from '../../store/authStore';
import { useTheme } from '../../theme/useTheme';

export default function HomeScreen() {
  const router = useRouter();
  const { colors } = useTheme();
  const user = useAuthStore((s) => s.user);
  const [conversations, setConversations] = useState<ConversationRow[]>([]);
  const [archivedCount, setArchivedCount] = useState(0);
  const [showArchived, setShowArchived] = useState(false);
  const [showNewChat, setShowNewChat] = useState(false);
  const [email, setEmail] = useState('');
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadConversations = useCallback(async () => {
    const [list, count] = await Promise.all([
      localDb.listConversations(showArchived),
      localDb.countArchivedConversations(),
    ]);
    setConversations(list);
    setArchivedCount(count);
    if (showArchived && count === 0) setShowArchived(false);
  }, [showArchived]);

  useFocusEffect(
    useCallback(() => {
      void loadConversations();
    }, [loadConversations]),
  );

  useEffect(() => chatService.subscribe(() => { void loadConversations(); }), [loadConversations]);

  const handleStartChat = async () => {
    setError(null);
    const clean = email.trim().toLowerCase();
    if (!clean) return;
    if (user && clean === user.email.toLowerCase()) {
      setError('You cannot start a chat with your own email.');
      return;
    }
    setSearching(true);
    try {
      const found = await chatService.lookupUserByEmail(clean);
      if (!found.devices || found.devices.length === 0) {
        setError('This user has no active devices yet.');
        return;
      }
      const conversationId = await chatService.startDirectChat(found, clean);
      setEmail('');
      setShowNewChat(false);
      router.push(`/chat/${encodeURIComponent(conversationId)}`);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setSearching(false);
    }
  };

  const openConversationActions = (item: ConversationRow) => {
    const isPinned = Boolean(item.pinnedAt);
    const isMuted = item.muted === 1;
    const isArchived = item.archived === 1;

    Alert.alert(item.peerName, 'Conversation options', [
      ...(!isArchived
        ? [
            {
              text: isPinned ? 'Unpin chat' : 'Pin chat',
              onPress: () => void localDb.setConversationPin(item.id, !isPinned).then(loadConversations),
            },
          ]
        : []),
      {
        text: isMuted ? 'Unmute notifications' : 'Mute notifications',
        onPress: () => void localDb.setConversationMuted(item.id, !isMuted).then(loadConversations),
      },
      {
        text: isArchived ? 'Unarchive chat' : 'Archive chat',
        onPress: () => void localDb.setConversationArchived(item.id, !isArchived).then(loadConversations),
      },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  return (
    <Screen>
      <View style={styles.bar}>
        <View>
          <AppText variant="headline">{showArchived ? 'Archived' : 'Pookie'}</AppText>
          {user ? <AppText variant="caption" muted>{user.displayName} · E2EE Active</AppText> : null}
        </View>
        <View style={styles.actions}>
          {!showArchived ? (
            <Button
              title={showNewChat ? 'Close' : 'New Chat'}
              onPress={() => {
                setError(null);
                setShowNewChat((v) => !v);
              }}
            />
          ) : null}
          {!showArchived ? <Button title="Group" variant="secondary" onPress={() => router.push('/new-group')} /> : null}
          <Button title="Settings" variant="secondary" onPress={() => router.push('/settings')} />
        </View>
      </View>

      {!showArchived ? (
        <Pressable
          onPress={() => router.push('/starred')}
          style={[styles.archiveBanner, { backgroundColor: colors.surface, borderColor: colors.border }]}
        >
          <AppText variant="label">{'\u2605'} Starred messages</AppText>
        </Pressable>
      ) : null}

      {archivedCount > 0 || showArchived ? (
        <Pressable
          onPress={() => setShowArchived((v) => !v)}
          style={[styles.archiveBanner, { backgroundColor: colors.surface, borderColor: colors.border }]}
        >
          <AppText variant="label">
            {showArchived ? '← Back to Active Chats' : `Archived Chats (${archivedCount})`}
          </AppText>
        </Pressable>
      ) : null}

      {showNewChat && !showArchived ? (
        <View style={[styles.newChatBox, { borderColor: colors.border, backgroundColor: colors.surface }]}>
          <AppText variant="title">Start encrypted chat</AppText>
          <TextField
            label="Recipient exact email"
            value={email}
            onChangeText={setEmail}
            placeholder="friend@example.com"
            autoCapitalize="none"
            keyboardType="email-address"
          />
          {error ? <AppText variant="caption" danger>{error}</AppText> : null}
          <Button title={searching ? 'Searching...' : 'Start Chat'} onPress={handleStartChat} disabled={searching} />
        </View>
      ) : null}

      {conversations.length === 0 ? (
        <View style={styles.center}>
          <EmptyState
            title={showArchived ? 'No archived chats' : 'No chats yet'}
            body={
              showArchived
                ? 'Long-press any chat to archive or unarchive it.'
                : "Tap New Chat and enter a friend's exact email to start an end-to-end encrypted conversation."
            }
          />
        </View>
      ) : (
        <FlatList
          data={conversations}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.list}
          renderItem={({ item }) => (
            <Pressable
              onPress={() => router.push(`/chat/${encodeURIComponent(item.id)}`)}
              onLongPress={() => openConversationActions(item)}
              style={[styles.row, { borderBottomColor: colors.border }]}
            >
              <View style={styles.rowMain}>
                <View style={styles.titleRow}>
                  <AppText variant="title">{item.peerName}</AppText>
                  {item.pinnedAt ? <AppText variant="caption" muted> · Pinned</AppText> : null}
                  {item.muted === 1 ? <AppText variant="caption" muted> · Muted</AppText> : null}
                </View>
                <AppText variant="caption" muted numberOfLines={1}>
                  {item.lastMessageText ?? item.peerEmail ?? 'Tap to send a message'}
                </AppText>
              </View>
              {item.unreadCount > 0 ? (
                <View style={[styles.badge, { backgroundColor: item.muted === 1 ? colors.textMuted : colors.accent }]}>
                  <AppText variant="caption" style={{ color: colors.onAccent, fontWeight: '700' }}>
                    {item.unreadCount}
                  </AppText>
                </View>
              ) : null}
            </Pressable>
          )}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  actions: { flexDirection: 'row', gap: 8 },
  archiveBanner: { paddingVertical: 10, paddingHorizontal: 14, borderRadius: 10, borderWidth: 1, marginBottom: 10 },
  newChatBox: { padding: 14, borderRadius: 12, borderWidth: 1, gap: 10, marginBottom: 12 },
  center: { flex: 1, justifyContent: 'center' },
  list: { paddingTop: 4 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowMain: { flex: 1, gap: 4, paddingRight: 12 },
  titleRow: { flexDirection: 'row', alignItems: 'center' },
  badge: { minWidth: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
});
