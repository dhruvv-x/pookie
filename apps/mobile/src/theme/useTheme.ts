import { useColorScheme } from 'react-native';
import type { ThemeColors } from './tokens';
import { darkColors, lightColors } from './tokens';

export function useTheme(): { colors: ThemeColors; isDark: boolean } {
  const scheme = useColorScheme();
  const isDark = scheme === 'dark';
  return { colors: isDark ? darkColors : lightColors, isDark };
}
