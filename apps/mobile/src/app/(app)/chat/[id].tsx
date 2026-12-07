
import { Stack, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FlatList,
  KeyboardAvoidingView,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { AppText } from '../../../components/AppText';
import type { ConversationRow, MessageRow } from '../../../db/database';
import { describeError } from '../../../lib/errorMessages';
import { formatLastSeen } from '../../../lib/time';
import { chatService, localDb } from '../../../services';
import { useTheme } from '../../../theme/useTheme';

const PAGE_SIZE = 60;

function tickLabel(status: MessageRow['status']): { text: string; read?: boolean; failed?: boolean } {
  switch (status) {
    case 'sending':
      return { text: '…' };
    case 'sent':
      return { text: '✓' };
    case 'delivered':
      return { text: '✓✓' };
    case 'read':
      return { text: '✓✓', read: true };
    case 'failed':
      return { text: 'Tap to retry', failed: true };
  }
}

export default function ChatScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const conversationId = decodeURIComponent(id ?? '');
  const { colors } = useTheme();
  const [conv, setConv] = useState<ConversationRow | null>(null);
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [draft, setDraft] = useState('');
  const [subtitle, setSubtitle] = useState<string>('');
  const [sendError, setSendError] = useState<string | null>(null);
  const [nearBottom, setNearBottom] = useState(true);
  const [unseenBelow, setUnseenBelow] = useState(0);

  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<FlatList<MessageRow>>(null);
  const prevCountRef = useRef(0);

  const computeSubtitle = useCallback((c: ConversationRow | null) => {
    if (!c) return '';
    if (chatService.isPeerTyping(c.peerUserId)) return 'typing...';
    const p = chatService.getPeerPresence(c.peerUserId);
    if (p.online) return 'Online';
    if (p.lastSeen) return `Last seen ${formatLastSeen(p.lastSeen)}`;
    return '';
  }, []);

  const reload = useCallback(async () => {
    if (!conversationId) return;
    const [c, msgs] = await Promise.all([
      localDb.getConversation(conversationId),
      localDb.listMessages(conversationId, PAGE_SIZE),
    ]);
    setConv(c);
    setSubtitle(computeSubtitle(c));
    setMessages((prev) => {
      if (prev.length > PAGE_SIZE && msgs.length === PAGE_SIZE) {
        const oldestCurrent = prev[0];
        const newestBatch = msgs[msgs.length - 1];
        if (oldestCurrent && newestBatch && oldestCurrent.createdAt < msgs[0]!.createdAt) {
          const map = new Map(prev.map((m) => [m.clientId, m]));
          for (const m of msgs) map.set(m.clientId, m);
          return Array.from(map.values()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        }
      }
      return msgs;
    });
    setHasOlder(msgs.length >= PAGE_SIZE);
  }, [conversationId, computeSubtitle]);

  useEffect(() => {
    chatService.setActiveConversation(conversationId);
    void reload().then(async () => {
      const c = await localDb.getConversation(conversationId);
      if (c) {
        await chatService.refreshPresence(c.peerUserId);
        setSubtitle(computeSubtitle(c));
      }
    });
    void chatService.markRead(conversationId);

    const unsub = chatService.subscribe(() => {
      void reload();
    });
    return () => {
      chatService.setActiveConversation(null);
      unsub();
    };
  }, [conversationId, reload, computeSubtitle]);

  useEffect(() => {
    if (messages.length > prevCountRef.current) {
      if (nearBottom) {
        setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 50);
      } else {
        setUnseenBelow((n) => n + (messages.length - prevCountRef.current));
      }
    }
    prevCountRef.current = messages.length;
  }, [messages.length, nearBottom]);

  const loadOlder = async () => {
    if (loadingOlder || !hasOlder || messages.length === 0) return;
    setLoadingOlder(true);
    try {
      const oldest = messages[0]!;
      const older = await localDb.listMessages(conversationId, PAGE_SIZE, oldest.createdAt);
      setHasOlder(older.length >= PAGE_SIZE);
      if (older.length > 0) {
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.clientId));
          const uniqueOlder = older.filter((m) => !seen.has(m.clientId));
          return [...uniqueOlder, ...prev];
        });
      }
    } finally {
      setLoadingOlder(false);
    }
  };

  const handleScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { layoutMeasurement, contentOffset, contentSize } = e.nativeEvent;
    const isBottom = layoutMeasurement.height + contentOffset.y >= contentSize.height - 80;
    setNearBottom(isBottom);
    if (isBottom && unseenBelow > 0) setUnseenBelow(0);
  };

  const handleChangeText = (text: string) => {
    setDraft(text);
    if (!conv) return;
    chatService.sendTyping(conv.peerUserId, text.length > 0);
    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(() => {
      chatService.sendTyping(conv.peerUserId, false);
    }, 2500);
  };

  const handleSend = async () => {
    if (!conv || !draft.trim()) return;
    const text = draft;
    setDraft('');
    setSendError(null);
    setNearBottom(true);
    chatService.sendTyping(conv.peerUserId, false);
    try {
      await chatService.sendDirectText({
        conversationId,
        peerUserId: conv.peerUserId,
        peerEmail: conv.peerEmail || undefined,
        peerName: conv.peerName,
        text,
      });
    } catch (err) {
      setSendError(describeError(err));
    }
  };

  return (
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={90}
    >
      <Stack.Screen
        options={{
          headerTitle: () => (
            <View>
              <AppText variant="title">{conv?.peerName ?? 'Chat'}</AppText>
              {subtitle ? (
                <AppText variant="caption" muted>
                  {subtitle}
                </AppText>
              ) : null}
            </View>
          ),
        }}
      />

      <FlatList
        ref={listRef}
        data={messages}
        keyExtractor={(item) => item.clientId}
        contentContainerStyle={styles.messagesList}
        onScroll={handleScroll}
        scrollEventThrottle={100}
        ListHeaderComponent={
          hasOlder ? (
            <Pressable
              onPress={loadOlder}
              disabled={loadingOlder}
              style={[styles.olderBtn, { backgroundColor: colors.surface, borderColor: colors.border }]}
            >
              <AppText variant="caption" muted>
                {loadingOlder ? 'Loading...' : 'Load earlier messages'}
              </AppText>
            </Pressable>
          ) : null
        }
        renderItem={({ item }) => {
          const mine = item.isMine === 1;
          const tick = mine ? tickLabel(item.status) : null;
          return (
            <Pressable
              disabled={item.status !== 'failed'}
              onPress={() => void chatService.retryMessage(item.clientId)}
              style={[
                styles.bubble,
                mine
                  ? { alignSelf: 'flex-end', backgroundColor: colors.accent }
                  : { alignSelf: 'flex-start', backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1 },
              ]}
            >
              <AppText style={{ color: mine ? colors.onAccent : colors.text }}>{item.text}</AppText>
              {tick ? (
                <AppText
                  variant="caption"
                  style={[
                    styles.tick,
                    { color: tick.failed ? colors.danger : tick.read ? '#93c5fd' : colors.onAccent },
                  ]}
                >
                  {tick.text}
                </AppText>
              ) : null}
            </Pressable>
          );
        }}
      />

      {unseenBelow > 0 ? (
        <Pressable
          onPress={() => {
            setUnseenBelow(0);
            setNearBottom(true);
            listRef.current?.scrollToEnd({ animated: true });
          }}
          style={[styles.jumpBtn, { backgroundColor: colors.accent }]}
        >
          <AppText variant="caption" style={{ color: colors.onAccent, fontWeight: '700' }}>
            ↓ {unseenBelow} new {unseenBelow === 1 ? 'message' : 'messages'}
          </AppText>
        </Pressable>
      ) : null}

      {sendError ? (
        <AppText variant="caption" danger style={styles.errorText}>
          {sendError}
        </AppText>
      ) : null}

      <View style={[styles.composer, { borderTopColor: colors.border, backgroundColor: colors.surface }]}>
        <TextInput
          value={draft}
          onChangeText={handleChangeText}
          placeholder="Message..."
          placeholderTextColor={colors.textMuted}
          style={[styles.input, { color: colors.text, borderColor: colors.border }]}
          multiline
        />
        <Pressable
          onPress={handleSend}
          disabled={!draft.trim()}
          style={[styles.sendBtn, { backgroundColor: draft.trim() ? colors.accent : colors.border }]}
        >
          <AppText style={{ color: colors.onAccent, fontWeight: '600' }}>Send</AppText>
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  messagesList: { padding: 16, gap: 8 },
olderBtn: { alignSelf: 'center', paddingVertical: 6, paddingHorizontal: 14, borderRadius: 16, borderWidth: 1, marginBottom: 8 },
bubble: { maxWidth: '80%', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 14 },
tick: { alignSelf: 'flex-end', fontSize: 11, marginTop: 2 },
jumpBtn: { position: 'absolute', right: 16, bottom: 72, paddingVertical: 8, paddingHorizontal: 14, borderRadius: 20 },
errorText: { paddingHorizontal: 16, paddingBottom: 4 },
composer: {
flexDirection: 'row',
alignItems: 'flex-end',
padding: 10,
gap: 8,
borderTopWidth: StyleSheet.hairlineWidth,
},
input: {
flex: 1,
minHeight: 40,
maxHeight: 110,
borderWidth: 1,
borderRadius: 20,
paddingHorizontal: 14,
paddingVertical: 8,
},
sendBtn: {
height: 40,
paddingHorizontal: 16,
borderRadius: 20,
alignItems: 'center',
justifyContent: 'center',
},
});
