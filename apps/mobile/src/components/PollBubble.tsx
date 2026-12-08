import { useMemo } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import type { PollPayload } from '@pookie/shared';
import { tallyPoll, toggleChoice, votePercent } from '../chat/poll';
import type { PollVoteRow } from '../db/database';
import { useTheme } from '../theme/useTheme';
import { AppText } from './AppText';

interface Props {
  poll: PollPayload;
  votes: PollVoteRow[];
  myId: string;
  isMine: boolean;
  /** Called with my new full choice list (`[]` = withdraw). Missing = read-only. */
  onVote?: (choices: number[]) => void;
}

/** Interactive poll: tap an option to vote, tap again to withdraw. Results are computed locally from the votes. */
export function PollBubble({ poll, votes, myId, isMine, onVote }: Props) {
  const { colors } = useTheme();
  const fg = isMine ? colors.onAccent : colors.text;
  const barColor = isMine ? colors.onAccent : colors.accent;

  const tally = useMemo(
    () => tallyPoll({ optionCount: poll.options.length, multi: poll.multi }, votes, myId),
    [poll.options.length, poll.multi, votes, myId],
  );

  return (
    <View style={styles.wrap}>
      <AppText style={{ color: fg, fontWeight: '700' }}>{'\u{1F4CA}'} {poll.question}</AppText>
      <AppText variant="caption" style={{ color: fg, opacity: 0.8 }}>
        {poll.multi ? 'Select one or more' : 'Select one'}
      </AppText>
      {poll.options.map((label, i) => {
        const count = tally.counts[i] ?? 0;
        const pct = votePercent(count, tally.totalVoters);
        const selected = tally.mine.includes(i);
        return (
          <Pressable
            key={i}
            disabled={!onVote}
            onPress={() => onVote?.(toggleChoice(tally.mine, i, poll.multi))}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            accessibilityLabel={`${label}, ${count} ${count === 1 ? 'vote' : 'votes'}${selected ? ', your choice' : ''}`}
            style={styles.option}
          >
            <View style={styles.optionRow}>
              <AppText style={{ color: fg, fontWeight: '700', width: 18 }}>{selected ? '\u2713' : poll.multi ? '\u25A1' : '\u25CB'}</AppText>
              <AppText style={{ color: fg, flex: 1, fontWeight: selected ? '700' : '400' }}>{label}</AppText>
              <AppText variant="caption" style={{ color: fg }}>{count}</AppText>
            </View>
            <View style={[styles.track, { backgroundColor: fg, opacity: 0.18 }]}>
              <View style={[styles.fill, { width: `${pct}%`, backgroundColor: barColor, opacity: 1 }]} />
            </View>
          </Pressable>
        );
      })}
      <AppText variant="caption" style={{ color: fg, opacity: 0.8 }}>
        {tally.totalVoters} {tally.totalVoters === 1 ? 'vote' : 'votes'}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 6, minWidth: 220 },
  option: { gap: 4, paddingVertical: 2 },
  optionRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  track: { height: 4, borderRadius: 2, overflow: 'hidden' },
  fill: { height: 4, borderRadius: 2 },
});
