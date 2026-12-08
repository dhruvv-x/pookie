import { memo, useMemo } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { effectiveDisplay, isControlPayload, payloadSchema, type ReplyRef } from '@pookie/shared';
import type { MessageRow, PollVoteRow, ReactionRow } from '../db/database';
import { useTheme } from '../theme/useTheme';
import { AppText } from './AppText';
import { RichMessageBubble } from './RichMessageBubble';

export interface ReactionSummary {
  emoji: string;
  count: number;
  mine: boolean;
}

export function summarizeReactions(rows: ReactionRow[], myId: string): ReactionSummary[] {
  const map = new Map<string, ReactionSummary>();
  for (const r of rows) {
    if (!r.emoji) continue;
    const cur = map.get(r.emoji) ?? { emoji: r.emoji, count: 0, mine: false };
    cur.count += 1;
    if (r.senderId === myId) cur.mine = true;
    map.set(r.emoji, cur);
  }
  return [...map.values()];
}

interface Props {
  row: MessageRow;
  mine: boolean;
  myId: string;
  peerName: string;
  tick: { text: string; read?: boolean; failed?: boolean } | null;
  reactions: ReactionSummary[];
  onPress: () => void;
  onLongPress: () => void;
  onQuotePress: (ref: string) => void;
  onReactionPress: (emoji: string) => void;
  /** polls only */
  pollVotes?: PollVoteRow[];
  onPollVote?: (choices: number[]) => void;
}

/** Everything around one message: quote, "Forwarded", edited / star / timer marks, ticks and reaction chips. */
function MessageBubbleImpl({ row, mine, myId, peerName, tick, reactions, onPress, onLongPress, onQuotePress, onReactionPress, pollVotes, onPollVote }: Props) {
  const { colors } = useTheme();

  const extras = useMemo(() => {
    if (!row.payloadJson) return { replyTo: undefined as ReplyRef | undefined, forwarded: false, sticker: false };
    try {
      const parsed = payloadSchema.safeParse(JSON.parse(row.payloadJson));
      if (parsed.success && !isControlPayload(parsed.data)) {
        const sticker = parsed.data.type === 'media' && effectiveDisplay(parsed.data) === 'sticker';
        return { replyTo: parsed.data.replyTo, forwarded: parsed.data.forwarded === true, sticker };
      }
    } catch {
      // fall through
    }
    return { replyTo: undefined, forwarded: false, sticker: false };
  }, [row.payloadJson]);

  if (row.kind === 'system') {
    return (
      <View style={styles.systemWrap}>
        <AppText variant="caption" muted style={styles.systemText}>
          {row.text}
        </AppText>
      </View>
    );
  }

  const deleted = row.deletedAt != null || row.kind === 'deleted';
  // A sticker has no bubble: it sits on the chat background, so its small texts use the muted colour (PROTOCOL.md section 25).
  const bare = extras.sticker && !deleted;
  const fg = bare ? colors.textMuted : mine ? colors.onAccent : colors.text;

  return (
    <View style={[styles.outer, { alignSelf: mine ? 'flex-end' : 'flex-start' }]}>
      <Pressable
        onPress={onPress}
        onLongPress={onLongPress}
        delayLongPress={250}
        style={[
          styles.bubble,
          bare
            ? styles.bareBubble
            : mine
              ? { backgroundColor: colors.accent }
              : { backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1 },
        ]}
      >
        {extras.forwarded && !deleted ? (
          <AppText variant="caption" style={{ color: fg, opacity: 0.75, fontStyle: 'italic' }}>
            {'↪'} Forwarded
          </AppText>
        ) : null}

        {extras.replyTo && !deleted ? (
          <Pressable
            onPress={() => onQuotePress(extras.replyTo!.ref)}
            style={[styles.quote, { borderLeftColor: mine && !bare ? colors.onAccent : colors.accent, backgroundColor: mine && !bare ? 'rgba(255,255,255,0.18)' : colors.surfaceAlt }]}
          >
            <AppText variant="caption" style={{ color: fg, fontWeight: '700' }}>
              {extras.replyTo.senderId === myId ? 'You' : peerName}
            </AppText>
            <AppText variant="caption" numberOfLines={2} style={{ color: fg, opacity: 0.85 }}>
              {extras.replyTo.preview}
            </AppText>
          </Pressable>
        ) : null}

        {deleted ? (
          <AppText style={{ color: fg, fontStyle: 'italic', opacity: 0.75 }}>{'\u{1F6AB}'} This message was deleted</AppText>
        ) : (
          <RichMessageBubble payloadJson={row.payloadJson} fallbackText={row.text} isMine={mine} myId={myId} pollVotes={pollVotes} onPollVote={onPollVote} />
        )}

        <View style={styles.meta}>
          {row.starred === 1 ? <AppText variant="caption" style={{ color: fg }}>{'★'}</AppText> : null}
          {row.expiresAt ? <AppText variant="caption" style={{ color: fg, opacity: 0.8 }}>{'⏳'}</AppText> : null}
          {row.editedAt && !deleted ? (
            <AppText variant="caption" style={{ color: fg, opacity: 0.75 }}>
              edited
            </AppText>
          ) : null}
          {tick ? (
            <AppText
              variant="caption"
              style={{ color: tick.failed ? colors.danger : tick.read ? '#93c5fd' : bare ? colors.textMuted : colors.onAccent, fontSize: 11 }}
            >
              {tick.text}
            </AppText>
          ) : null}
        </View>
      </Pressable>

      {reactions.length > 0 ? (
        <View style={[styles.reactions, { alignSelf: mine ? 'flex-end' : 'flex-start' }]}>
          {reactions.map((r) => (
            <Pressable
              key={r.emoji}
              onPress={() => onReactionPress(r.emoji)}
              style={[
                styles.chip,
                {
                  backgroundColor: r.mine ? colors.accentSoft : colors.surface,
                  borderColor: r.mine ? colors.accent : colors.border,
                },
              ]}
            >
              <AppText variant="caption">
                {r.emoji}
                {r.count > 1 ? ` ${r.count}` : ''}
              </AppText>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export const MessageBubble = memo(MessageBubbleImpl);

const styles = StyleSheet.create({
  outer: { maxWidth: '80%' },
  bubble: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 14, gap: 4 },
  bareBubble: { backgroundColor: 'transparent', paddingHorizontal: 0, paddingVertical: 0 },
  quote: { borderLeftWidth: 3, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 4, gap: 1 },
  meta: { flexDirection: 'row', alignSelf: 'flex-end', gap: 6, alignItems: 'center' },
  reactions: { flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginTop: -6, paddingHorizontal: 6 },
  chip: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 7, paddingVertical: 1 },
  systemWrap: { alignSelf: 'center', paddingVertical: 4, paddingHorizontal: 12 },
  systemText: { textAlign: 'center' },
});
