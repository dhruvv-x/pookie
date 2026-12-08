import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { AudioModule, RecordingPresets, useAudioRecorder } from "expo-audio";
import { DISAPPEARING_UI_PRESETS, payloadSchema, REPORT_REASONS, type PlaintextPayload, type ReportReason } from "@pookie/shared";
import { AppText } from "../../../components/AppText";
import { ActionList, type ListAction } from "../../../components/ActionList";
import { ForwardPicker } from "../../../components/ForwardPicker";
import { MessageActionSheet, type SheetAction } from "../../../components/MessageActionSheet";
import { MessageBubble, summarizeReactions } from "../../../components/MessageBubble";
import { PollComposer } from "../../../components/PollComposer";
import { StickerSheet } from "../../../components/StickerSheet";
import { canDeleteForEveryone, canEditNow, timerLabel } from "../../../chat/controlRules";
import { schedulePresets } from "../../../chat/scheduleRules";
import { savedKindFor } from "../../../chat/stickerRules";
import type { ConversationRow, MessageRow, PollVoteRow, ReactionRow } from "../../../db/database";
import { describeError } from "../../../lib/errorMessages";
import { formatLastSeen } from "../../../lib/time";
import {
  getCurrentCoords,
  pickDocumentFile,
  pickFirstContact,
  pickImageOrVideo,
} from "../../../media/pickers";
import { chatService, localDb } from "../../../services";
import { addSavedFromFile, stickerErrorText, type SendableSticker } from "../../../stickers/stickerStore";
import { useAuthStore } from "../../../store/authStore";
import { useTheme } from "../../../theme/useTheme";

const PAGE_SIZE = 60;

function tickLabel(status: MessageRow["status"]): {
  text: string;
  read?: boolean;
  failed?: boolean;
} {
  switch (status) {
    case "sending":
      return { text: "…" };
    case "sent":
      return { text: "✓" };
    case "delivered":
      return { text: "✓✓" };
    case "read":
      return { text: "✓✓", read: true };
    case "failed":
      return { text: "Tap to retry", failed: true };
  }
}

export default function ChatScreen() {
  const router = useRouter();
  const { id, msg: jumpParam } = useLocalSearchParams<{ id: string; msg?: string }>();
  const isGroupChat = decodeURIComponent(id ?? '').startsWith('g:');
  const groupId = isGroupChat ? decodeURIComponent(id ?? '').slice(2) : '';
  const conversationId = decodeURIComponent(id ?? "");
  const { colors } = useTheme();
  const [conv, setConv] = useState<ConversationRow | null>(null);
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [draft, setDraft] = useState("");
  const [subtitle, setSubtitle] = useState<string>("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [keyChanged, setKeyChanged] = useState(false);
  const [peerBlocked, setPeerBlocked] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [nearBottom, setNearBottom] = useState(true);
  const [unseenBelow, setUnseenBelow] = useState(0);
  const [recording, setRecording] = useState(false);
  const recordStartRef = useRef<number>(0);
  const myId = useAuthStore((st) => st.user?.id ?? "");
  const [reactionRows, setReactionRows] = useState<ReactionRow[]>([]);
  const [pollVoteRows, setPollVoteRows] = useState<PollVoteRow[]>([]);
  const [attachOpen, setAttachOpen] = useState(false);
  const [pollOpen, setPollOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [stickersOpen, setStickersOpen] = useState(false);
  const [actionRow, setActionRow] = useState<MessageRow | null>(null);
  const [forwardRow, setForwardRow] = useState<MessageRow | null>(null);
  const [replyTarget, setReplyTarget] = useState<MessageRow | null>(null);
  const [editing, setEditing] = useState<MessageRow | null>(null);
  const inputRef = useRef<TextInput>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [searchHits, setSearchHits] = useState<string[]>([]);
  const [searchPos, setSearchPos] = useState(0);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchSeqRef = useRef(0);
  const pendingJumpRef = useRef<string | null>(null);
  const suppressAutoScrollRef = useRef(false);
  const jumpedParamRef = useRef<string | null>(null);
  const messagesRef = useRef<MessageRow[]>([]);

  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<FlatList<MessageRow>>(null);
  const prevCountRef = useRef(0);

  const computeSubtitle = useCallback((c: ConversationRow | null) => {
    if (!c) return "";
    if (chatService.isPeerTyping(c.peerUserId)) return "typing...";
    const p = chatService.getPeerPresence(c.peerUserId);
    if (p.online) return "Online";
    if (p.lastSeen) return `Last seen ${formatLastSeen(p.lastSeen)}`;
    return "";
  }, []);

  const reload = useCallback(async () => {
    if (!conversationId) return;
    const [c, msgs, reacts, votes] = await Promise.all([
      localDb.getConversation(conversationId),
      localDb.listMessages(conversationId, PAGE_SIZE),
      localDb.listReactions(conversationId),
      localDb.listPollVotes(conversationId),
    ]);
    setConv(c);
    setReactionRows(reacts);
    setPollVoteRows(votes);
    setSubtitle(computeSubtitle(c));
    setMessages((prev) => {
      if (prev.length > PAGE_SIZE && msgs.length === PAGE_SIZE) {
        const oldestCurrent = prev[0];
        const newestBatch = msgs[msgs.length - 1];
        if (
          oldestCurrent &&
          newestBatch &&
          oldestCurrent.createdAt < msgs[0]!.createdAt
        ) {
          const map = new Map(prev.map((m) => [m.clientId, m]));
          for (const m of msgs) map.set(m.clientId, m);
          return Array.from(map.values()).sort((a, b) =>
            a.createdAt.localeCompare(b.createdAt),
          );
        }
      }
      return msgs;
    });
    setHasOlder(msgs.length >= PAGE_SIZE);
  }, [conversationId, computeSubtitle]);

  // Phase 10: notice a changed peer key as soon as the chat opens (1:1 only), and keep the banner in sync.
  const peerUserIdForKeys = !isGroupChat ? conv?.peerUserId : undefined;
  useEffect(() => {
    if (!peerUserIdForKeys) return;
    let alive = true;
    void chatService.refreshPeerKeys(peerUserIdForKeys).then((v) => alive && setKeyChanged(v)).catch(() => undefined);
    // Phase 10b: local copy first (works offline), then the server list.
    void chatService.isBlocked(peerUserIdForKeys).then((v) => alive && setPeerBlocked(v));
    void chatService.listBlockedUsers().catch(() => undefined);
    const unsub = chatService.subscribe(() => {
      void chatService.hasKeyChangeBanner(peerUserIdForKeys).then((v) => alive && setKeyChanged(v));
      void chatService.isBlocked(peerUserIdForKeys).then((v) => alive && setPeerBlocked(v));
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [peerUserIdForKeys]);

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
      if (suppressAutoScrollRef.current) {
        suppressAutoScrollRef.current = false;
      } else if (nearBottom) {
        setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 50);
      } else {
        setUnseenBelow((n) => n + (messages.length - prevCountRef.current));
      }
    }
    prevCountRef.current = messages.length;
  }, [messages.length, nearBottom]);

  messagesRef.current = messages;

  const scrollToMessageId = useCallback((clientId: string) => {
    const index = messagesRef.current.findIndex((m) => m.clientId === clientId);
    if (index >= 0) listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.3 });
  }, []);

  // After a jump replaced the list, scroll once the new rows are rendered.
  useEffect(() => {
    const target = pendingJumpRef.current;
    if (!target || !messages.some((m) => m.clientId === target)) return;
    pendingJumpRef.current = null;
    const t = setTimeout(() => scrollToMessageId(target), 80);
    return () => clearTimeout(t);
  }, [messages, scrollToMessageId]);

  /** Scrolls to a message (loading older rows from the local DB if needed) and highlights it briefly. */
  const jumpToMessage = useCallback(
    async (clientId: string) => {
      setHighlightId(clientId);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => setHighlightId(null), 2500);
      if (messagesRef.current.some((m) => m.clientId === clientId)) {
        scrollToMessageId(clientId);
        return;
      }
      const row = await localDb.getMessage(clientId);
      if (!row || row.conversationId !== conversationId || row.hidden === 1) return;
      const rows = await localDb.listMessagesFrom(conversationId, row.createdAt);
      if (!rows.some((m) => m.clientId === clientId)) return;
      if (rows.length > messagesRef.current.length) suppressAutoScrollRef.current = true;
      pendingJumpRef.current = clientId;
      setNearBottom(false);
      setMessages(rows);
      setHasOlder(true);
    },
    [conversationId, scrollToMessageId],
  );

  // Opened from the Home search: jump to the matched message once the chat has loaded.
  useEffect(() => {
    if (!jumpParam || !conv || jumpedParamRef.current === jumpParam) return;
    const t = setTimeout(() => {
      jumpedParamRef.current = jumpParam;
      void jumpToMessage(jumpParam);
    }, 100);
    return () => clearTimeout(t);
  }, [jumpParam, conv, jumpToMessage]);

  // In-chat search (local only, newest match first).
  useEffect(() => {
    const q = searchText.trim();
    const seq = ++searchSeqRef.current;
    if (!searchOpen || !q) {
      setSearchHits([]);
      setSearchPos(0);
      return;
    }
    const timer = setTimeout(() => {
      void localDb.searchMessages(q, conversationId, 200).then((found) => {
        if (seq !== searchSeqRef.current) return;
        setSearchHits(found.map((h) => h.clientId));
        setSearchPos(0);
        if (found[0]) void jumpToMessage(found[0].clientId);
      });
    }, 250);
    return () => clearTimeout(timer);
  }, [searchText, searchOpen, conversationId, jumpToMessage]);

  const stepSearch = (delta: number) => {
    if (searchHits.length === 0) return;
    const next = (searchPos + delta + searchHits.length) % searchHits.length;
    setSearchPos(next);
    void jumpToMessage(searchHits[next]!);
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchText("");
    setHighlightId(null);
  };

  const loadOlder = async () => {
    if (loadingOlder || !hasOlder || messages.length === 0) return;
    setLoadingOlder(true);
    try {
      const oldest = messages[0]!;
      const older = await localDb.listMessages(
        conversationId,
        PAGE_SIZE,
        oldest.createdAt,
      );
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
    const isBottom =
      layoutMeasurement.height + contentOffset.y >= contentSize.height - 80;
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
    setSendError(null);
    chatService.sendTyping(conv.peerUserId, false);

    if (editing) {
      const target = editing;
      setEditing(null);
      setDraft("");
      try {
        await chatService.editMessage(conversationId, target.clientId, text);
      } catch (err) {
        setSendError(describeError(err));
      }
      return;
    }

    const replyTo = replyTarget ? chatService.buildReplyRef(replyTarget) : null;
    setDraft("");
    setReplyTarget(null);
    setNearBottom(true);
    try {
      if (isGroupChat) { await chatService.sendGroupPayload(groupId, { v: 1, type: 'text', text: text.trim(), ...(replyTo ? { replyTo } : {}), ...(conv.disappearSeconds > 0 ? { ttl: conv.disappearSeconds as 86400 | 604800 } : {}) }); } else { await chatService.sendDirectText({ conversationId, peerUserId: conv.peerUserId, peerEmail: conv.peerEmail || undefined, peerName: conv.peerName, text, replyTo: replyTo ?? undefined }); }
    } catch (err) {
      setSendError(describeError(err));
    }
  };

  // ---- message actions (Phase 7)
  const reactionsByTarget = useMemo(() => {
    const grouped = new Map<string, ReactionRow[]>();
    for (const r of reactionRows) {
      const list = grouped.get(r.target) ?? [];
      list.push(r);
      grouped.set(r.target, list);
    }
    return grouped;
  }, [reactionRows]);

  const myReactionOn = useCallback(
    (clientId: string): string | null =>
      reactionRows.find((r) => r.target === clientId && r.senderId === myId)?.emoji ?? null,
    [reactionRows, myId],
  );

  const toggleReaction = useCallback(
    async (row: MessageRow, emoji: string) => {
      try {
        await chatService.reactTo(conversationId, row.clientId, myReactionOn(row.clientId) === emoji ? null : emoji);
      } catch (err) {
        setSendError(describeError(err));
      }
    },
    [conversationId, myReactionOn],
  );

  const scrollToQuoted = (ref: string) => {
    const index = messages.findIndex((m) => m.clientId === ref);
    if (index >= 0) listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.3 });
  };

  const confirmDeleteForEveryone = (row: MessageRow) => {
    Alert.alert("Delete for everyone?", "This message will be removed for you and for the other person.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete for everyone",
        style: "destructive",
        onPress: () => void chatService.deleteForEveryone(conversationId, row.clientId).catch((e) => setSendError(describeError(e))),
      },
    ]);
  };

  // Phase 11c: a received (or own) PNG / WebP / GIF image can be kept in "My stickers" / "Saved GIFs" (PROTOCOL.md section 25.2)
  type MediaPayload = Extract<PlaintextPayload, { type: "media" }>;
  const savableImage = (row: MessageRow): MediaPayload | null => {
    if (!row.payloadJson) return null;
    try {
      const parsed = payloadSchema.safeParse(JSON.parse(row.payloadJson));
      if (parsed.success && parsed.data.type === "media" && parsed.data.mediaKind === "image" && savedKindFor(parsed.data.mime)) return parsed.data;
    } catch {
      // not a media message
    }
    return null;
  };

  const saveImageAsSticker = async (p: MediaPayload) => {
    try {
      const uri = await chatService.resolveMediaUri(p);
      const saved = await addSavedFromFile(localDb, { uri, mime: p.mime, width: p.width, height: p.height });
      Alert.alert("Saved", saved.kind === "gif" ? "Added to GIFs." : "Added to My stickers.");
    } catch (e) {
      Alert.alert("Could not save", stickerErrorText(e));
    }
  };

  const sendSticker = async (item: SendableSticker) => {
    if (!conv) return;
    setSendError(null);
    try {
      await chatService.sendMediaFile({
        conversationId,
        peerUserId: conv.peerUserId,
        peerEmail: conv.peerEmail || undefined,
        peerName: conv.peerName,
        localUri: item.uri,
        mediaKind: "image",
        mime: item.mime,
        name: item.name,
        display: item.display,
        width: item.width,
        height: item.height,
        sizeHint: item.size,
      });
      setNearBottom(true);
      await localDb.pushRecentSticker(item.ref).catch(() => undefined);
    } catch (e) {
      setSendError(describeError(e));
    }
  };

  const buildActions = (row: MessageRow): SheetAction[] => {
    const close = () => setActionRow(null);
    const deleted = row.deletedAt != null || row.kind === "deleted";
    const list: SheetAction[] = [];
    if (!deleted) {
      list.push({
        key: "reply",
        label: "Reply",
        onPress: () => {
          close();
          setEditing(null);
          setReplyTarget(row);
          inputRef.current?.focus();
        },
      });
      list.push({ key: "forward", label: "Forward", onPress: () => { close(); setForwardRow(row); } });
      const savable = savableImage(row);
      if (savable) {
        list.push({
          key: "saveSticker",
          label: savedKindFor(savable.mime) === "gif" ? "Save GIF" : "Save to My stickers",
          onPress: () => { close(); void saveImageAsSticker(savable); },
        });
      }
      if (canEditNow(row)) {
        list.push({
          key: "edit",
          label: "Edit",
          onPress: () => {
            close();
            setReplyTarget(null);
            setEditing(row);
            setDraft(row.text);
            inputRef.current?.focus();
          },
        });
      }
      list.push({
        key: "star",
        label: row.starred === 1 ? "Unstar" : "Star",
        onPress: () => { close(); void chatService.toggleStar(row.clientId); },
      });
    }
    list.push({
      key: "deleteMe",
      label: "Delete for me",
      danger: true,
      onPress: () => { close(); void chatService.deleteForMe(row.clientId); },
    });
    if (canDeleteForEveryone(row)) {
      list.push({ key: "deleteAll", label: "Delete for everyone", danger: true, onPress: () => { close(); confirmDeleteForEveryone(row); } });
    }
    return list;
  };

  const peerLabel = conv?.peerName ?? "this contact";

  const confirmBlock = () => {
    if (!conv) return;
    Alert.alert(`Block ${peerLabel}?`, "They will not be able to message you, and they will not be told. Messages they send while blocked are never delivered.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Block",
        style: "destructive",
        onPress: () => {
          void chatService.blockUser(conv.peerUserId).catch((err) => Alert.alert("Could not block", describeError(err)));
        },
      },
    ]);
  };

  const doUnblock = () => {
    if (!conv) return;
    void chatService.unblockUser(conv.peerUserId).catch((err) => Alert.alert("Could not unblock", describeError(err)));
  };

  const sendReport = (reason: ReportReason) => {
    if (!conv) return;
    setReportOpen(false);
    Alert.alert(
      `Report ${peerLabel}?`,
      "Only the reason is sent to POOKIE. No messages are attached, and the server cannot read your chat.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Send report",
          onPress: () => {
            void (async () => {
              try {
                await chatService.reportUser(conv.peerUserId, { reason });
                if (peerBlocked) {
                  Alert.alert("Report sent", "Thank you.");
                } else {
                  Alert.alert("Report sent", `Do you also want to block ${peerLabel}?`, [
                    { text: "Not now", style: "cancel" },
                    { text: "Block", style: "destructive", onPress: confirmBlock },
                  ]);
                }
              } catch (err) {
                Alert.alert("Could not send the report", describeError(err));
              }
            })();
          },
        },
      ],
    );
  };

  const menuActions: ListAction[] = conv
    ? [
        { key: "verify", label: "Verify safety number", onPress: () => { setMenuOpen(false); router.push("/verify/" + encodeURIComponent(conv.peerUserId)); } },
        peerBlocked
          ? { key: "unblock", label: `Unblock ${peerLabel}`, onPress: () => { setMenuOpen(false); doUnblock(); } }
          : { key: "block", label: `Block ${peerLabel}`, danger: true, onPress: () => { setMenuOpen(false); confirmBlock(); } },
        { key: "report", label: `Report ${peerLabel}`, danger: true, onPress: () => { setMenuOpen(false); setReportOpen(true); } },
      ]
    : [];

  const REASON_LABELS: Record<ReportReason, string> = {
    spam: "Spam",
    abuse: "Abuse",
    harassment: "Harassment",
    illegal: "Illegal content",
    other: "Something else",
  };
  const reportActions: ListAction[] = REPORT_REASONS.map((r) => ({ key: r, label: REASON_LABELS[r], onPress: () => sendReport(r) }));

  const handleTimerMenu = () => {
    if (!conv) return;
    Alert.alert(
      "Disappearing messages",
      `New messages vanish from both phones after the timer. Now: ${timerLabel(conv.disappearSeconds)}.`,
      [
        ...DISAPPEARING_UI_PRESETS.map((p) => ({
          text: p.seconds === conv.disappearSeconds ? `${p.label} (current)` : p.label,
          onPress: () => void chatService.setDisappearing(conversationId, p.seconds).catch((e) => setSendError(describeError(e))),
        })),
        { text: "Cancel", style: "cancel" as const },
      ],
    );
  };

  // The "+" menu is an ActionList (an Android Alert shows at most 3 buttons). Groups carry text and polls only for now.
  const openAttachMenu = () => {
    if (conv) setAttachOpen(true);
  };
  const pollAction: ListAction = {
    key: 'poll',
    label: 'Poll',
    onPress: () => {
      setAttachOpen(false);
      setPollOpen(true);
    },
  };
  const directAttachActions: ListAction[] = !conv ? [] : [
      {
        key: 'photo',
        label: 'Photo or Video',
        onPress: () => { setAttachOpen(false); void (async () => {
          try {
            const res = await pickImageOrVideo();
            if (res) await chatService.sendMediaFile({ conversationId, peerUserId: conv.peerUserId, peerEmail: conv.peerEmail || undefined, peerName: conv.peerName, localUri: res.uri, mediaKind: res.mediaKind, mime: res.mime, name: res.name });
          } catch (e) { setSendError(describeError(e)); }
        })(); },
      },
      {
        key: 'file',
        label: 'Document / File',
        onPress: () => { setAttachOpen(false); void (async () => {
          try {
            const doc = await pickDocumentFile();
            if (doc) await chatService.sendMediaFile({ conversationId, peerUserId: conv.peerUserId, peerEmail: conv.peerEmail || undefined, peerName: conv.peerName, localUri: doc.uri, mediaKind: 'file', mime: doc.mime, name: doc.name });
          } catch (e) { setSendError(describeError(e)); }
        })(); },
      },
      {
        key: 'contact',
        label: 'Contact',
        onPress: () => { setAttachOpen(false); void (async () => {
          try {
            const c = await pickFirstContact();
            if (c) await chatService.sendContentPayload({ conversationId, peerUserId: conv.peerUserId, peerEmail: conv.peerEmail || undefined, peerName: conv.peerName, payload: { v: 1, type: 'contact', ...c } });
          } catch (e) { setSendError(describeError(e)); }
        })(); },
      },
      {
        key: 'location',
        label: 'Current Location',
        onPress: () => { setAttachOpen(false); void (async () => {
          try {
            const coords = await getCurrentCoords();
            await chatService.sendContentPayload({ conversationId, peerUserId: conv.peerUserId, peerEmail: conv.peerEmail || undefined, peerName: conv.peerName, payload: { v: 1, type: 'location', ...coords, label: 'Current Location' } });
          } catch (e) { setSendError(describeError(e)); }
        })(); },
      },
      {
        key: 'live',
        label: 'Live Location (15 min)',
        onPress: () => { setAttachOpen(false); void (async () => {
          try {
            const coords = await getCurrentCoords();
            const liveUntil = new Date(Date.now() + 15 * 60_000).toISOString();
            await chatService.sendContentPayload({ conversationId, peerUserId: conv.peerUserId, peerEmail: conv.peerEmail || undefined, peerName: conv.peerName, payload: { v: 1, type: 'location', ...coords, label: 'Live Location', liveUntil } });
          } catch (e) { setSendError(describeError(e)); }
        })(); },
      },
  ];
  // Phase 11b: schedule the typed text (text only for now; media needs the blob-lifetime rule of PROTOCOL 24.1)
  const scheduleDraft = async (when: Date) => {
    setScheduleOpen(false);
    if (!conv || !draft.trim()) return;
    setSendError(null);
    try {
      await chatService.scheduleContent({
        conversationId,
        peerUserId: conv.peerUserId,
        peerEmail: conv.peerEmail || undefined,
        peerName: conv.peerName,
        payload: { v: 1, type: 'text', text: draft.trim() },
        scheduledFor: when,
      });
      setDraft("");
      Alert.alert('Scheduled', `It will be sent ${when.toLocaleString()}. See Settings > Scheduled messages.`);
    } catch (e) {
      setSendError(describeError(e));
    }
  };
  const scheduleAction: ListAction = {
    key: 'schedule',
    label: 'Schedule send (typed text)',
    onPress: () => {
      setAttachOpen(false);
      if (!draft.trim() || editing) Alert.alert('Schedule send', 'Type your message first, then choose Schedule send.');
      else setScheduleOpen(true);
    },
  };
  const stickersAction: ListAction = {
    key: 'stickers',
    label: 'Stickers & GIFs',
    onPress: () => {
      setAttachOpen(false);
      setStickersOpen(true);
    },
  };
  const attachActions: ListAction[] = [...(conv ? [stickersAction] : []), scheduleAction, pollAction, ...directAttachActions];

  const sendPollDraft = async (draftPoll: { question: string; options: string[]; multi: boolean }) => {
    try {
      await chatService.sendPoll({ conversationId, ...draftPoll });
      setNearBottom(true);
    } catch (err) {
      setSendError(describeError(err));
    }
  };

  const pollVotesByTarget = useMemo(() => {
    const grouped = new Map<string, PollVoteRow[]>();
    for (const v of pollVoteRows) {
      const list = grouped.get(v.target) ?? [];
      list.push(v);
      grouped.set(v.target, list);
    }
    return grouped;
  }, [pollVoteRows]);

  const voteOnPoll = useCallback(
    async (row: MessageRow, choices: number[]) => {
      try {
        await chatService.voteOnPoll(conversationId, row.clientId, choices);
      } catch (err) {
        setSendError(describeError(err));
      }
    },
    [conversationId],
  );

  const toggleVoiceRecord = async () => {
    try {
      if (!recording) {
        const perm = await AudioModule.requestRecordingPermissionsAsync();
        if (!perm.granted) {
          setSendError("Microphone permission denied");
          return;
        }
        await recorder.prepareToRecordAsync();
        recorder.record();
        recordStartRef.current = Date.now();
        setRecording(true);
      } else {
        await recorder.stop();
        setRecording(false);
        const uri = recorder.uri;
        const durationMs = Date.now() - recordStartRef.current;
        if (uri && conv) {
          await chatService.sendMediaFile({ conversationId, peerUserId: conv.peerUserId, peerEmail: conv.peerEmail || undefined, peerName: conv.peerName, localUri: uri, mediaKind: 'audio', mime: 'audio/m4a', name: 'voice-note.m4a', durationMs });
        }
      }
    } catch (err) {
      setRecording(false);
      setSendError(describeError(err));
    }
  };

  return (
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: colors.background }]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      keyboardVerticalOffset={90}
    >
      <Stack.Screen
        options={{
          headerTitle: () => (
            <View>
              <AppText variant="title">{conv?.peerName ?? "Chat"}</AppText>
              {subtitle || (conv && conv.disappearSeconds > 0) ? (
                <AppText variant="caption" muted>
                  {[subtitle, conv && conv.disappearSeconds > 0 ? `\u23F3 ${timerLabel(conv.disappearSeconds)}` : ""]
                    .filter(Boolean)
                    .join("  \u00B7  ")}
                </AppText>
              ) : null}
            </View>
          ),
          headerRight: () => (<View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>{!isGroupChat && conv ? (<Pressable onPress={() => router.push('/verify/' + encodeURIComponent(conv.peerUserId))} hitSlop={10} accessibilityLabel="Verify safety number"><AppText style={{ fontSize: 18 }}>{"\u{1F512}"}</AppText></Pressable>) : null}{!isGroupChat && conv ? (<Pressable onPress={() => setMenuOpen(true)} hitSlop={10} accessibilityLabel="More options"><AppText style={{ fontSize: 20, fontWeight: '700' }}>{"\u22EE"}</AppText></Pressable>) : null}<Pressable onPress={() => (searchOpen ? closeSearch() : setSearchOpen(true))} hitSlop={10} accessibilityLabel="Search in chat"><AppText style={{ fontSize: 18 }}>{"\u{1F50D}"}</AppText></Pressable>{isGroupChat ? (<Pressable onPress={() => router.push('/group/' + encodeURIComponent(groupId))} hitSlop={10}><AppText variant='caption' style={{ fontWeight: '700' }}>Info</AppText></Pressable>) : null}
            <Pressable onPress={handleTimerMenu} hitSlop={10} accessibilityLabel="Disappearing messages">
              <AppText style={{ fontSize: 20 }}>{conv && conv.disappearSeconds > 0 ? "\u23F3" : "\u23F1\uFE0F"}</AppText>
            </Pressable></View>
          ),
        }}
      />

      {searchOpen ? (
        <View style={[styles.searchBar, { backgroundColor: colors.surface, borderBottomColor: colors.border }]}>
          <TextInput
            value={searchText}
            onChangeText={setSearchText}
            placeholder="Search in this chat"
            placeholderTextColor={colors.textMuted}
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            style={[styles.searchInput, { color: colors.text, borderColor: colors.border }]}
          />
          <AppText variant="caption" muted>
            {searchText.trim() ? (searchHits.length > 0 ? `${searchPos + 1}/${searchHits.length}` : "0") : ""}
          </AppText>
          <Pressable onPress={() => stepSearch(1)} hitSlop={8} accessibilityLabel="Older match">
            <AppText variant="label">{"\u2191"}</AppText>
          </Pressable>
          <Pressable onPress={() => stepSearch(-1)} hitSlop={8} accessibilityLabel="Newer match">
            <AppText variant="label">{"\u2193"}</AppText>
          </Pressable>
          <Pressable onPress={closeSearch} hitSlop={8} accessibilityLabel="Close search">
            <AppText variant="label">{"\u2715"}</AppText>
          </Pressable>
        </View>
      ) : null}

      <FlatList
        ref={listRef}
        data={messages}
        extraData={highlightId}
        keyExtractor={(item) => item.clientId}
        contentContainerStyle={styles.messagesList}
        onScroll={handleScroll}
        scrollEventThrottle={100}
        ListHeaderComponent={
          hasOlder ? (
            <Pressable
              onPress={loadOlder}
              disabled={loadingOlder}
              style={[
                styles.olderBtn,
                { backgroundColor: colors.surface, borderColor: colors.border },
              ]}
            >
              <AppText variant="caption" muted>
                {loadingOlder ? "Loading..." : "Load earlier messages"}
              </AppText>
            </Pressable>
          ) : null
        }
        onScrollToIndexFailed={(info) => {
          listRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
          setTimeout(() => {
            listRef.current?.scrollToIndex({ index: info.index, animated: true, viewPosition: 0.3 });
          }, 100);
        }}
        renderItem={({ item }) => {
          const mine = item.isMine === 1;
          const deleted = item.deletedAt != null || item.kind === "deleted";
          return (
            <View style={highlightId === item.clientId ? [styles.highlight, { backgroundColor: colors.accentSoft }] : undefined}>
            <MessageBubble
              row={item}
              mine={mine}
              myId={myId}
              peerName={conv?.peerName ?? "Contact"}
              tick={mine && !deleted && item.kind !== "system" ? tickLabel(item.status) : null}
              reactions={summarizeReactions(reactionsByTarget.get(item.clientId) ?? [], myId)}
              onPress={() => {
                if (item.status === "failed") void chatService.retryMessage(item.clientId);
              }}
              onLongPress={() => {
                if (item.kind !== "system") setActionRow(item);
              }}
              onQuotePress={scrollToQuoted}
              onReactionPress={(emoji) => void toggleReaction(item, emoji)}
              pollVotes={item.kind === "poll" ? (pollVotesByTarget.get(item.clientId) ?? []) : undefined}
              onPollVote={item.kind === "poll" ? (choices) => void voteOnPoll(item, choices) : undefined}
            />
            </View>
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
          <AppText
            variant="caption"
            style={{ color: colors.onAccent, fontWeight: "700" }}
          >
            {"\u2193"} {unseenBelow} new{" "}
            {unseenBelow === 1 ? "message" : "messages"}
          </AppText>
        </Pressable>
      ) : null}

      {keyChanged && conv && !isGroupChat ? (
        <View style={[styles.banner, { backgroundColor: colors.surface, borderTopColor: colors.border }]}>
          <Pressable style={styles.bannerText} onPress={() => router.push('/verify/' + encodeURIComponent(conv.peerUserId))}>
            <AppText variant="caption" danger style={{ fontWeight: '700' }}>
              Safety number changed
            </AppText>
            <AppText variant="caption" muted>
              {conv.peerName}&apos;s security keys changed (for example a new phone). Tap to verify.
            </AppText>
          </Pressable>
          <Pressable hitSlop={10} onPress={() => void chatService.dismissKeyChange(conv.peerUserId)} accessibilityLabel="Dismiss">
            <AppText variant="caption" style={{ fontWeight: '700' }}>
              Dismiss
            </AppText>
          </Pressable>
        </View>
      ) : null}
      {sendError ? (
        <AppText variant="caption" danger style={styles.errorText}>
          {sendError}
        </AppText>
      ) : null}

      {replyTarget || editing ? (
        <View style={[styles.banner, { backgroundColor: colors.surface, borderTopColor: colors.border }]}>
          <View style={styles.bannerText}>
            <AppText variant="caption" style={{ color: colors.accent, fontWeight: "700" }}>
              {editing ? "Editing message" : `Replying to ${replyTarget!.isMine === 1 ? "yourself" : conv?.peerName ?? "contact"}`}
            </AppText>
            <AppText variant="caption" muted numberOfLines={1}>
              {(editing ?? replyTarget)!.text}
            </AppText>
          </View>
          <Pressable
            hitSlop={10}
            onPress={() => {
              if (editing) setDraft("");
              setEditing(null);
              setReplyTarget(null);
            }}
          >
            <AppText variant="label">{"\u2715"}</AppText>
          </Pressable>
        </View>
      ) : null}

      {peerBlocked && !isGroupChat ? (
        <View style={[styles.banner, { backgroundColor: colors.surface, borderTopColor: colors.border }]}>
          <View style={styles.bannerText}>
            <AppText variant="caption" style={{ fontWeight: "700" }}>
              You blocked {peerLabel}
            </AppText>
            <AppText variant="caption" muted>
              Unblock to send messages.
            </AppText>
          </View>
          <Pressable hitSlop={10} onPress={doUnblock} accessibilityLabel="Unblock">
            <AppText variant="caption" style={{ color: colors.accent, fontWeight: "700" }}>
              Unblock
            </AppText>
          </Pressable>
        </View>
      ) : (
      <View
        style={[
          styles.composer,
          { borderTopColor: colors.border, backgroundColor: colors.surface },
        ]}
      >
        <Pressable
          onPress={openAttachMenu}
          style={[styles.iconBtn, { borderColor: colors.border }]}
        >
          <AppText
            style={{ color: colors.text, fontWeight: "700", fontSize: 18 }}
          >
            +
          </AppText>
        </Pressable>
        <TextInput
          ref={inputRef}
          value={draft}
          onChangeText={handleChangeText}
          placeholder={recording ? "Recording voice note..." : "Message..."}
          placeholderTextColor={colors.textMuted}
          style={[
            styles.input,
            { color: colors.text, borderColor: colors.border },
          ]}
          multiline
          editable={!recording}
        />
        {draft.trim() ? (
          <Pressable
            onPress={handleSend}
            onLongPress={editing ? undefined : () => setScheduleOpen(true)}
            style={[styles.sendBtn, { backgroundColor: colors.accent }]}
          >
            <AppText style={{ color: colors.onAccent, fontWeight: "600" }}>
              {editing ? "Save" : "Send"}
            </AppText>
          </Pressable>
        ) : (
          <Pressable
            onPress={() => void toggleVoiceRecord()}
            style={[
              styles.sendBtn,
              { backgroundColor: recording ? colors.danger : colors.accent },
            ]}
          >
            <AppText style={{ color: colors.onAccent, fontWeight: "600" }}>
              {recording ? "Stop" : "Mic"}
            </AppText>
          </Pressable>
        )}
      </View>
      )}

      <ActionList visible={menuOpen} title={peerLabel} actions={menuActions} onClose={() => setMenuOpen(false)} />
      <ActionList visible={attachOpen} title="Share" actions={attachActions} onClose={() => setAttachOpen(false)} />
      <PollComposer visible={pollOpen} onClose={() => setPollOpen(false)} onSend={(d) => void sendPollDraft(d)} />
      <ActionList
        visible={scheduleOpen}
        title="Send later"
        actions={scheduleOpen ? schedulePresets(new Date()).map((p) => ({ key: p.key, label: p.label, onPress: () => void scheduleDraft(p.date) })) : []}
        onClose={() => setScheduleOpen(false)}
      />
      <ActionList
        visible={reportOpen}
        title={`Report ${peerLabel}`}
        subtitle="Choose a reason. No messages are attached."
        actions={reportActions}
        onClose={() => setReportOpen(false)}
      />

      <MessageActionSheet
        visible={actionRow != null}
        myReaction={actionRow ? myReactionOn(actionRow.clientId) : null}
        actions={actionRow ? buildActions(actionRow) : []}
        onReact={(emoji) => {
          const row = actionRow;
          setActionRow(null);
          if (row) void toggleReaction(row, emoji);
        }}
        onClose={() => setActionRow(null)}
      />

      <StickerSheet visible={stickersOpen} db={localDb} onClose={() => setStickersOpen(false)} onSend={(item) => void sendSticker(item)} />

      <ForwardPicker
        visible={forwardRow != null}
        onClose={() => setForwardRow(null)}
        onPick={(target) => {
          const row = forwardRow;
          setForwardRow(null);
          if (row) {
            void chatService.forwardMessage(row, target).catch((e) => setSendError(describeError(e)));
          }
        }}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  messagesList: { padding: 16, gap: 8 },
  searchBar: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  searchInput: { flex: 1, height: 38, borderWidth: 1, borderRadius: 19, paddingHorizontal: 14 },
  highlight: { borderRadius: 14, marginHorizontal: -6, paddingHorizontal: 6, paddingVertical: 2 },
  olderBtn: {
    alignSelf: "center",
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderRadius: 16,
    borderWidth: 1,
    marginBottom: 8,
  },
  bubble: {
    maxWidth: "80%",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 14,
  },
  tick: { alignSelf: "flex-end", fontSize: 11, marginTop: 2 },
  jumpBtn: {
    position: "absolute",
    right: 16,
    bottom: 72,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 20,
  },
  errorText: { paddingHorizontal: 16, paddingBottom: 4 },
  banner: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth },
  bannerText: { flex: 1 },
  composer: {
    flexDirection: "row",
    alignItems: "flex-end",
    padding: 10,
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  iconBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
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
    alignItems: "center",
    justifyContent: "center",
  },
});
