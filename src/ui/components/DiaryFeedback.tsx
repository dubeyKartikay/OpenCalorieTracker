import { createContext, useContext, useLayoutEffect, useState, type PropsWithChildren } from 'react';
import { StyleSheet, Text, View, type TextStyle } from 'react-native';
import { useIsFocused } from 'expo-router';
import Animated, {
  cancelAnimation, Easing, Extrapolation, interpolate, interpolateColor, useAnimatedStyle,
  useDerivedValue, useReducedMotion, useSharedValue, withTiming, type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useAppRuntime } from '../../app/AppRuntimeContext';
import type { AppController } from '../../app/controller';
import { colors } from '../tokens';
import { number } from '../format';
import { getCounterRollPlan, resolveDiaryFeedbackDecision } from './diaryFeedbackState';
import { HoldCompletionRing } from './gestures/HoldCompletionRing';

type Day = Awaited<ReturnType<AppController['day']>>;
type Feedback = {
  added: object;
  previous: Day;
  meals: Set<string>;
  clock: SharedValue<number>;
};
const FeedbackContext = createContext<Feedback | null>(null);
export const useDiaryFeedback = () => useContext(FeedbackContext);

// Both diary tabs can show today. Only the first visible one plays a given save.
const presented = new WeakSet<object>();
const duration = 820;

export function DiaryFeedback({ date, revision, day, children }: PropsWithChildren<{
  date: string; revision: number; day: Day | undefined;
}>) {
  const { controller } = useAppRuntime();
  const focused = useIsFocused();
  const reduced = useReducedMotion();
  const [prior, setPrior] = useState({ date, revision, day });
  const clock = useSharedValue(0);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  // Inside PageBody so a covered diary only starts its clock on composer dismissal.
  const changed = prior.revision !== revision || prior.date !== date;
  if (changed || prior.day !== day) setPrior({ date, revision, day });
  const added = changed ? controller.additionsSince(date, prior.revision) : undefined;
  const decision = resolveDiaryFeedbackDecision({
    focused,
    reduced,
    date,
    revision,
    day,
    prior,
    added,
    undoKind: controller.undoAction?.kind,
    alreadyPresented: Boolean(added && presented.has(added)),
    hasActiveFeedback: Boolean(feedback),
  });
  if (decision.kind === 'start') {
    setFeedback({ added: decision.added, previous: decision.previous, meals: decision.meals, clock });
  } else if (decision.kind === 'clear' && feedback !== null) {
    setFeedback(null);
  }

  useLayoutEffect(() => {
    if (!feedback) return;
    presented.add(feedback.added);
    const finish = () => setFeedback(current => current === feedback ? null : current);
    clock.set(0);
    clock.set(withTiming(duration, { duration, easing: Easing.linear }, finished => {
      if (finished) scheduleOnRN(finish);
    }));
    return () => {
      cancelAnimation(clock);
      clock.set(0);
    };
  }, [clock, feedback]);

  return <FeedbackContext.Provider value={feedback}>{children}</FeedbackContext.Provider>;
}

export function MealLight({ clock }: { clock: SharedValue<number> }) {
  const light = useAnimatedStyle(() => ({
    opacity: interpolate(clock.value, [0, 140, 320, 690], [0, 0.13, 0.09, 0], Extrapolation.CLAMP),
    transform: [{ scaleX: 1 - 0.86 * (1 - Math.min(1, clock.value / 440)) ** 3 }],
  }));
  return <Animated.View pointerEvents="none" style={[styles.light, light]} />;
}

export function MealConfirmation({ clock }: { clock: SharedValue<number> }) {
  const sweep = useDerivedValue(() =>
    1 - (1 - Math.min(1, clock.value / 420)) ** 2);
  const ring = useAnimatedStyle(() => ({
    opacity: interpolate(clock.value, [0, 65, 390, 720], [0, 1, 1, 0], Extrapolation.CLAMP),
    transform: [{ scale: interpolate(clock.value, [0, 260, 420, 720], [0.88, 1.03, 1, 1.18], Extrapolation.CLAMP) }],
  }));
  return <Animated.View pointerEvents="none" style={[styles.ring, ring]}>
    <HoldCompletionRing progress={sweep} size={46} strokeWidth={2} trackOpacity={0} />
  </Animated.View>;
}

type Reading = number | null | undefined;
interface CounterProps {
  value: Reading;
  previous: Reading;
  style: TextStyle;
  delay?: number;
  tint?: string;
}

// Use the final formatted string for layout and accessibility throughout.
// No per-frame JS formatting, live-region chatter or changing digit widths.
export function DiaryCounter({ value, previous, style, delay = 115, tint = colors.accent }: CounterProps) {
  const feedback = useDiaryFeedback();
  const to = number(value);
  const from = feedback && number(previous);
  return <View style={styles.window}>
    {feedback && from && from !== to
      ? <Roll clock={feedback.clock} from={from} to={to} value={value} previous={previous}
          style={style} delay={delay} tint={tint} />
      : <Text style={style}>{to}</Text>}
  </View>;
}

function Roll({ clock, from, to, value, previous, delay, style, tint }: {
  clock: SharedValue<number>; from: string; to: string; value: Reading; previous: Reading;
  delay: number; style: TextStyle; tint: string;
}) {
  const { roll, direction, align } = getCounterRollPlan({ from, to, value, previous, textAlign: style.textAlign });
  const distance = (style.fontSize ?? 16) * direction;
  const restColor = String(style.color ?? colors.ink);
  const oldAlignStyle = align === 'right' ? styles.oldRight : align === 'center' ? styles.oldCenter : styles.oldLeft;
  const outgoing = useAnimatedStyle(() => {
    const t = clock.value - delay;
    return {
      opacity: interpolate(t, [0, 140], [1, 0], Extrapolation.CLAMP),
      transform: [{ translateY: interpolate(t, [0, 190], [0, -distance], Extrapolation.CLAMP) }],
    };
  });
  const incoming = useAnimatedStyle(() => {
    const t = clock.value - delay;
    return {
      opacity: roll
        ? interpolate(t, [15, 165], [0, 1], Extrapolation.CLAMP)
        : interpolate(t, [0, 150], [0.65, 1], Extrapolation.CLAMP),
      color: interpolateColor(t, [190, 500], [tint, restColor]),
      transform: [{ translateY: distance * interpolate(t, [0, 125, 230, 340],
        [roll ? 0.95 : 0.21, roll ? 0.14 : 0.03, -0.04, 0], Extrapolation.CLAMP) }],
    };
  });
  return <>
    <Animated.Text style={[style, incoming]}>{to}</Animated.Text>
    {roll && <Animated.Text accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      aria-hidden numberOfLines={1} style={[style, styles.old, oldAlignStyle, outgoing]}>{from}</Animated.Text>}
  </>;
}

const styles = StyleSheet.create({
  light: {
    position: 'absolute', left: -6, right: -8, height: 52, borderRadius: 26,
    backgroundColor: colors.accent, transformOrigin: 'left center',
  },
  ring: { position: 'absolute', width: 46, height: 46, alignItems: 'center', justifyContent: 'center' },
  window: { overflow: 'hidden', paddingHorizontal: 4, marginHorizontal: -4 },
  old: { position: 'absolute', top: 0 },
  oldLeft: { left: 4, right: -64, textAlign: 'left' },
  oldRight: { left: -64, right: 4, textAlign: 'right' },
  oldCenter: { left: -32, right: -32, textAlign: 'center' },
});
