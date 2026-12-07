import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { radius, spacing } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';
import { AppText } from './AppText';

export const QUICK_REACTIONS = ['\u{1F44D}', '❤️', '\u{1F602}', '\u{1F62E}', '\u{1F622}', '\u{1F64F}'] as const;

export interface SheetAction {
  key: string;
  label: string;
  danger?: boolean;
  onPress: () => void;
}

interface Props {
  visible: boolean;
  /** my current reaction on this message, to highlight it */
  myReaction: string | null;
  actions: SheetAction[];
  onReact: (emoji: string) => void;
  onClose: () => void;
}

/** Long-press menu: quick reactions on top, then the actions that are valid for this message. */
export function MessageActionSheet({ visible, myReaction, actions, onReact, onClose }: Props) {
  const { colors } = useTheme();
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={[styles.sheet, { backgroundColor: colors.surface, borderColor: colors.border }]} onPress={() => undefined}>
          <View style={styles.reactionRow}>
            {QUICK_REACTIONS.map((e) => (
              <Pressable
                key={e}
                onPress={() => onReact(e)}
                style={[styles.emoji, myReaction === e ? { backgroundColor: colors.accentSoft } : null]}
              >
                <AppText style={styles.emojiText}>{e}</AppText>
              </Pressable>
            ))}
          </View>
          {actions.map((a) => (
            <Pressable key={a.key} onPress={a.onPress} style={[styles.action, { borderTopColor: colors.border }]}>
              <AppText variant="label" danger={a.danger}>
                {a.label}
              </AppText>
            </Pressable>
          ))}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' },
  sheet: {
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    borderWidth: 1,
    paddingBottom: spacing.xl,
    paddingTop: spacing.md,
  },
  reactionRow: { flexDirection: 'row', justifyContent: 'space-around', paddingHorizontal: spacing.md, paddingBottom: spacing.md },
  emoji: { width: 46, height: 46, borderRadius: 23, alignItems: 'center', justifyContent: 'center' },
  emojiText: { fontSize: 26, lineHeight: 32 },
  action: { paddingVertical: 14, paddingHorizontal: spacing.xl, borderTopWidth: StyleSheet.hairlineWidth },
});
