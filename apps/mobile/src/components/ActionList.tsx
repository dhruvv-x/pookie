import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { radius, spacing } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';
import { AppText } from './AppText';

export interface ListAction {
  key: string;
  label: string;
  danger?: boolean;
  onPress: () => void;
}

interface Props {
  visible: boolean;
  title?: string;
  subtitle?: string;
  actions: ListAction[];
  onClose: () => void;
}

/** Bottom sheet with a plain list of actions (more than the 3 buttons an Android Alert can show). */
export function ActionList({ visible, title, subtitle, actions, onClose }: Props) {
  const { colors } = useTheme();
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={[styles.sheet, { backgroundColor: colors.surface, borderColor: colors.border }]} onPress={() => undefined}>
          {title ? (
            <View style={styles.header}>
              <AppText variant="label">{title}</AppText>
              {subtitle ? (
                <AppText variant="caption" muted>
                  {subtitle}
                </AppText>
              ) : null}
            </View>
          ) : null}
          {actions.map((a) => (
            <Pressable key={a.key} onPress={a.onPress} style={[styles.action, { borderTopColor: colors.border }]}>
              <AppText variant="label" danger={a.danger}>
                {a.label}
              </AppText>
            </Pressable>
          ))}
          <Pressable onPress={onClose} style={[styles.action, { borderTopColor: colors.border }]}>
            <AppText variant="label" muted>
              Cancel
            </AppText>
          </Pressable>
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
  header: { paddingHorizontal: spacing.xl, paddingBottom: spacing.md, gap: 2 },
  action: { paddingVertical: 14, paddingHorizontal: spacing.xl, borderTopWidth: StyleSheet.hairlineWidth },
});
