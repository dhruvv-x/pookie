import type { Ref } from 'react';
import { useState } from 'react';
import type { TextInputProps } from 'react-native';
import { Pressable, StyleSheet, TextInput, View } from 'react-native';
import { fonts, fontSize, radius, spacing } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';
import { AppText } from './AppText';

interface Props extends Omit<TextInputProps, 'style'> {
  label: string;
  error?: string | null;
  inputRef?: Ref<TextInput>;
}

export function TextField({ label, error, inputRef, secureTextEntry, ...rest }: Props) {
  const { colors } = useTheme();
  const [hidden, setHidden] = useState(true);
  const isPassword = secureTextEntry === true;

  return (
    <View style={styles.wrap}>
      <AppText variant="label" muted>
        {label}
      </AppText>
      <View
        style={[
          styles.field,
          { backgroundColor: colors.surface, borderColor: error ? colors.danger : colors.border },
        ]}
      >
        <TextInput
          {...rest}
          ref={inputRef}
          secureTextEntry={isPassword && hidden}
          placeholderTextColor={colors.textMuted}
          style={[styles.input, { color: colors.text, fontFamily: fonts.regular }]}
        />
        {isPassword ? (
          <Pressable accessibilityRole="button" onPress={() => setHidden((h) => !h)} hitSlop={8}>
            <AppText variant="label" style={{ color: colors.accent }}>
              {hidden ? 'Show' : 'Hide'}
            </AppText>
          </Pressable>
        ) : null}
      </View>
      {error ? (
        <AppText variant="caption" danger>
          {error}
        </AppText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: spacing.xs },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: spacing.lg,
    minHeight: 50,
    gap: spacing.md,
  },
  input: { flex: 1, fontSize: fontSize.body, paddingVertical: 12 },
});
