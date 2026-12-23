import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Platform, Pressable, StyleSheet, Text, View, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';
import Animated, {
  Easing,
  interpolateColor,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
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

/** Cross-platform accessibility and focus hiding: native a11y props plus DOM `inert`/`aria-hidden` on web. */
export function hiddenSubtreeProps(hidden: boolean): Record<string, unknown> {
  if (Platform.OS === 'web') {
    return hidden ? { inert: true, 'aria-hidden': true } : {};
  }
  return {
    accessibilityElementsHidden: hidden,
    importantForAccessibility: hidden ? 'no-hide-descendants' : 'auto',
  };
}

/** Keep the final layout in place while its contents come into focus, top to bottom. */
export function DraftReveal({ children, delay = 0, duration = 420, enabled = true }: {
  children: ReactNode;
  delay?: number;
  duration?: number;
  enabled?: boolean;
}) {
  const reduced = useReducedMotion();
  const immediate = !enabled || reduced;
  const progress = useSharedValue(immediate ? 1 : 0);
  const [revealed, setRevealed] = useState(immediate || delay <= 0);
  useEffect(() => {
    if (immediate) return;
    progress.set(withDelay(delay, withTiming(1, { duration, easing: Easing.out(Easing.cubic) })));
    if (delay <= 0) return;
    const timer = setTimeout(() => setRevealed(true), delay + Math.round(duration * 0.25));
    return () => clearTimeout(timer);
  }, [delay, duration, immediate, progress]);
  const isRevealed = immediate || delay <= 0 || revealed;
  const style = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [{ translateY: 10 * (1 - progress.value) }],
    pointerEvents: progress.value < 0.25 ? 'none' : 'auto',
  }));
  if (immediate) return <>{children}</>;
  return (
    <Animated.View
      {...hiddenSubtreeProps(!isRevealed)}
      style={style}
    >
      {children}
    </Animated.View>
  );
}

/** Quiet lock shimmer that fires when a slot reel or draft row snaps into place. */
export function LockFlash({ tint = colors.success }: { tint?: string }) {
  const flash = useSharedValue(0);
  const reduced = useReducedMotion();
  useEffect(() => {
    if (!reduced) flash.set(withTiming(1, { duration: 440, easing: Easing.out(Easing.cubic) }));
  }, [flash, reduced]);
  const style = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(flash.value, [0, 0.28, 1], [tint + '00', tint + '38', tint + '00']),
  }));
  return reduced ? null : <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, style]} />;
}

/** Reserve the final width so the title never reflows while the number rolls up. */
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
  const flash = useSharedValue(0);
  const textFlashStyle = useAnimatedStyle(() => ({
    color: interpolateColor(flash.value, [0, 0.35, 1], [colors.ink, colors.accent, colors.ink]),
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
    const duration = 680;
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
    flash.set(0);
    flash.set(withDelay(duration - 90, withTiming(1, { duration: 340 })));
    return () => cancelAnimationFrame(frame);
  }, [value, reduced, flash]);

  return (
    <Animated.View
      accessible
      accessibilityLiveRegion="polite"
      accessibilityLabel={(estimated ? 'About ' : '') + number(value) + ' ' + unit}
      style={styles.total}
    >
      <View>
        <Text accessible={false} aria-hidden style={[styles.value, styles.reserve]}>{estimated ? '~' : ''}{number(value)}</Text>
        <AnimatedText style={[styles.value, styles.counter, !reduced && textFlashStyle]}>
          {estimated ? '~' : ''}{number(reduced || value === null ? value : shown)}
        </AnimatedText>
      </View>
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
  reserve: { opacity: 0 },
  counter: { position: 'absolute', right: 0, top: 0 },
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
    backgroundColor: colors.ink,
    opacity: 0.24,
  },
});
