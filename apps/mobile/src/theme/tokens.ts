// Design tokens. ONE accent colour; everything else is neutral.
export interface ThemeColors {
  background: string;
  surface: string;
  surfaceAlt: string;
  text: string;
  textMuted: string;
  border: string;
  accent: string;
  accentSoft: string;
  onAccent: string;
  danger: string;
  skeleton: string;
}

const ACCENT = '#5B5BF0';

export const lightColors: ThemeColors = {
  background: '#FFFFFF',
  surface: '#F5F6FA',
  surfaceAlt: '#ECEEF4',
  text: '#11131A',
  textMuted: '#5F6577',
  border: '#E1E4EC',
  accent: ACCENT,
  accentSoft: '#E9E9FD',
  onAccent: '#FFFFFF',
  danger: '#D93A4A',
  skeleton: '#E3E6EE',
};

export const darkColors: ThemeColors = {
  background: '#0E1016',
  surface: '#171A23',
  surfaceAlt: '#1F2330',
  text: '#F2F3F8',
  textMuted: '#9AA1B5',
  border: '#272B3A',
  accent: '#7B7BFF',
  accentSoft: '#25274A',
  onAccent: '#0E1016',
  danger: '#FF6B78',
  skeleton: '#252937',
};

export const spacing = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
export const radius = { sm: 8, md: 12, lg: 16, pill: 999 } as const;

export const fonts = {
  regular: 'Inter_400Regular',
  medium: 'Inter_500Medium',
  semibold: 'Inter_600SemiBold',
  bold: 'Inter_700Bold',
} as const;

export const fontSize = { caption: 12, body: 15, bodyLg: 17, title: 22, headline: 30 } as const;
