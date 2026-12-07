import { useEffect } from 'react';
import type { DimensionValue, ViewStyle } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';
import { radius } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';

interface Props {
  width?: DimensionValue;
  height?: number;
  style?: ViewStyle;
}

/** Pulsing placeholder block shown while data loads. */
export function Skeleton({ width = '100%', height = 16, style }: Props) {
  const { colors } = useTheme();
  const opacity = useSharedValue(0.45);

  useEffect(() => {
    opacity.value = withRepeat(withTiming(1, { duration: 800 }), -1, true);
  }, [opacity]);

  const animated = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View
      style={[{ width, height, borderRadius: radius.sm, backgroundColor: colors.skeleton }, style, animated]}
    />
  );
}
