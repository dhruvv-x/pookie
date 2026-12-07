import type { ReactNode } from 'react';
import { KeyboardAvoidingView, Platform, RefreshControl, ScrollView, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { spacing } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';

interface Props {
  children: ReactNode;
  /** safe-area edges to respect; screens under a navigation header use ['bottom'] only */
  edges?: Array<'top' | 'bottom' | 'left' | 'right'>;
  refreshing?: boolean;
  onRefresh?: () => void;
}

/** Scrollable, keyboard-aware screen with the theme background. */
export function Screen({ children, edges = ['top', 'bottom', 'left', 'right'], refreshing, onRefresh }: Props) {
  const { colors } = useTheme();
  return (
    <SafeAreaView style={[styles.flex, { backgroundColor: colors.background }]} edges={edges}>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            onRefresh ? <RefreshControl refreshing={refreshing === true} onRefresh={onRefresh} tintColor={colors.accent} /> : undefined
          }
        >
          {children}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { flexGrow: 1, padding: spacing.xl, gap: spacing.lg },
});
