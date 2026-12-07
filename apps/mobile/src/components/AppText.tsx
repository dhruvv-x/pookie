import type { TextProps } from 'react-native';
import { Text } from 'react-native';
import { fonts, fontSize } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';

type Variant = 'headline' | 'title' | 'body' | 'label' | 'caption';

interface Props extends TextProps {
  variant?: Variant;
  muted?: boolean;
  danger?: boolean;
}

const VARIANTS: Record<Variant, { fontFamily: string; fontSize: number; lineHeight: number }> = {
  headline: { fontFamily: fonts.bold, fontSize: fontSize.headline, lineHeight: 36 },
  title: { fontFamily: fonts.semibold, fontSize: fontSize.title, lineHeight: 28 },
  body: { fontFamily: fonts.regular, fontSize: fontSize.body, lineHeight: 22 },
  label: { fontFamily: fonts.medium, fontSize: fontSize.body, lineHeight: 20 },
  caption: { fontFamily: fonts.regular, fontSize: fontSize.caption, lineHeight: 16 },
};

export function AppText({ variant = 'body', muted, danger, style, ...rest }: Props) {
  const { colors } = useTheme();
  const color = danger ? colors.danger : muted ? colors.textMuted : colors.text;
  return <Text {...rest} style={[VARIANTS[variant], { color }, style]} />;
}
