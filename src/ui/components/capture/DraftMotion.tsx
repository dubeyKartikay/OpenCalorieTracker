import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Platform, Pressable, StyleSheet, Text, View, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';
import Animated, {
  Easing,
  interpolateColor,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { hapticMedium, hapticSelection } from '../../haptics';
import { colors, tabularNums } from '../../tokens';
import { number } from '../../format';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);
const AnimatedText = Animated.createAnimatedComponent(Text);

/** Crisp physical spring detent on press — tactile, calm, zero bounce slop. */
export function SpringPressable({
  scaleTo = 0.96,
  style,
  children,
  onPressIn,
  onPressOut,
  disabled,
  ...rest
}: PressableProps & {
  scaleTo?: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const scale = useSharedValue(1);
  const animStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  return (
    <AnimatedPressable
      {...rest}
      disabled={disabled}
      onPressIn={e => {
        if (!reduced && !disabled) {
          scale.set(withTiming(scaleTo, { duration: 85, easing: Easing.out(Easing.quad) }));
        }
        onPressIn?.(e);
      }}
      onPressOut={e => {
        if (!reduced) {
          scale.set(withSpring(1, { damping: 15, stiffness: 380, mass: 0.65 }));
        }
        onPressOut?.(e);
      }}
      style={[style, animStyle]}
    >
      {children}
    </AnimatedPressable>
  );
}

/**
 * Mechanical micro-shake / thump driver for tactile confirmation and error feedback.
 * Disabled automatically when Reduce Motion is enabled.
 */
export function useMicroShake() {
  const reduced = useReducedMotion();
  const offsetX = useSharedValue(0);
  const offsetY = useSharedValue(0);
  const scale = useSharedValue(1);

  const triggerThump = useCallback((strength = 1) => {
    if (reduced) return;
    offsetY.set(
      withSequence(
        withTiming(2.5 * strength, { duration: 48, easing: Easing.out(Easing.quad) }),
        withTiming(-1 * strength, { duration: 70, easing: Easing.out(Easing.quad) }),
        withSpring(0, { damping: 16, stiffness: 360, mass: 0.6 }),
      ),
    );
    scale.set(
      withSequence(
        withTiming(1 - 0.01 * strength, { duration: 48 }),
        withTiming(1 + 0.012 * strength, { duration: 85, easing: Easing.out(Easing.cubic) }),
        withSpring(1, { damping: 15, stiffness: 340, mass: 0.65 }),
      ),
    );
  }, [offsetY, reduced, scale]);

  const triggerShake = useCallback(() => {
    if (reduced) return;
    offsetX.set(
      withSequence(
        withTiming(-5, { duration: 45 }),
        withTiming(5, { duration: 55 }),
        withTiming(-3.5, { duration: 50 }),
        withTiming(2.5, { duration: 45 }),
        withTiming(0, { duration: 45, easing: Easing.out(Easing.quad) }),
      ),
    );
  }, [offsetX, reduced]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: offsetX.value },
      { translateY: offsetY.value },
      { scale: scale.value },
    ],
  }));

  return { animatedStyle, triggerThump, triggerShake };
}

/** Quiet lock shimmer that fires when a slot reel or draft row snaps into place. */
export function LockFlash({ tint = colors.success }: { tint?: string }) {
  const flash = useSharedValue(0);
  const reduced = useReducedMotion();
  useEffect(() => {
    if (!reduced) flash.set(withTiming(1, { duration: 440, easing: Easing.out(Easing.cubic) }));
  }, [flash, reduced]);
  const style = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(flash.value, [0, 1], [tint + '33', tint + '00']),
  }));
  return reduced ? null : <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, style]} />;
}

/** Mechanical odometer readout: rolls smoothly with subtle haptic ticks, snaps scale + bright peak on lock. */
export function DraftTotal({ value, from, estimated, unit }: {
  value: number | null;
  from: number | null;
  estimated: boolean;
  unit: 'kcal' | 'kJ';
}) {
  const reduced = useReducedMotion();
  const initialFrom = from ?? 0;
  const last = useRef(initialFrom);
  const [shown, setShown] = useState(initialFrom);
  const scale = useSharedValue(1);
  const offsetY = useSharedValue(0);
  const flash = useSharedValue(0);
  const popStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: offsetY.value }, { scale: scale.value }],
  }));
  const textFlashStyle = useAnimatedStyle(() => ({
    color: interpolateColor(flash.value, [0, 1], [colors.ink, '#ffffff']),
  }));

  useEffect(() => {
    if (reduced || value === null) return;
    const target = Math.round(value);
    const startVal = last.current;
    if (startVal === target) {
      setShown(target);
      return;
    }
    const start = performance.now();
    const duration = 420;
    let frame: number;
    let landed = false;
    let ticksFired = 0;
    const tick = () => {
      const t = Math.min(1, (performance.now() - start) / duration);
      const eased = 1 - (1 - t) ** 3;
      const next = Math.round(startVal + (target - startVal) * eased);
      last.current = next;
      setShown(next);
      if (ticksFired === 0 && t >= 0.25) {
        ticksFired = 1;
        hapticSelection();
      } else if (ticksFired === 1 && t >= 0.6) {
        ticksFired = 2;
        hapticSelection();
      }
      if (t < 1) {
        frame = requestAnimationFrame(tick);
      } else if (!landed) {
        landed = true;
        hapticMedium();
      }
    };
    frame = requestAnimationFrame(tick);
    scale.set(
      withDelay(
        duration - 60,
        withSequence(
          withTiming(1.12, { duration: 90, easing: Easing.out(Easing.cubic) }),
          withSpring(1, { damping: 14, stiffness: 340, mass: 0.65 }),
        ),
      ),
    );
    offsetY.set(
      withDelay(
        duration - 60,
        withSequence(
          withTiming(-2, { duration: 80 }),
          withSpring(0, { damping: 15, stiffness: 360, mass: 0.6 }),
        ),
      ),
    );
    flash.set(
      withDelay(
        duration - 60,
        withSequence(
          withTiming(1, { duration: 90 }),
          withTiming(0, { duration: 220, easing: Easing.out(Easing.quad) }),
        ),
      ),
    );
    return () => cancelAnimationFrame(frame);
  }, [value, reduced, scale, offsetY, flash]);

  return (
    <Animated.View
      accessible
      accessibilityLiveRegion="polite"
      accessibilityLabel={(estimated ? 'About ' : '') + number(value) + ' ' + unit}
      style={[styles.total, popStyle]}
    >
      <AnimatedText style={[styles.value, !reduced && textFlashStyle]}>
        {estimated ? '~' : ''}{number(reduced || value === null ? value : shown)}
      </AnimatedText>
      <Text style={styles.unit}>{unit}</Text>
    </Animated.View>
  );
}

/** Subtle monochrome specular sweep over a solid Doop `colors.accent` button on arrival/revision. */
export function DraftButtonFill({
  triggerKey = 0,
}: {
  triggerKey?: number | string;
}) {
  const reduced = useReducedMotion();
  const progress = useSharedValue(0);

  useEffect(() => {
    if (reduced) return;
    progress.set(0);
    progress.set(
      withDelay(
        260,
        withTiming(1, { duration: 640, easing: Easing.inOut(Easing.quad) }),
      ),
    );
  }, [progress, reduced, triggerKey]);

  const style = useAnimatedStyle(() => ({ left: `${progress.value * 146 - 32}%` as const }));

  if (reduced) return null;
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Animated.View style={[styles.sheen, style]} />
    </View>
  );
}

const styles = StyleSheet.create({
  total: { flexDirection: 'row', gap: 3, alignItems: 'baseline' },
  value: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontWeight: 'bold',
    ...tabularNums,
    fontSize: 24,
    color: colors.ink,
  },
  unit: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', fontSize: 11, color: colors.muted },
  sheen: {
    position: 'absolute',
    width: '16%',
    top: -16,
    bottom: -16,
    transform: [{ skewX: '-22deg' }],
    backgroundColor: 'rgba(255,255,255,0.28)',
  },
});
