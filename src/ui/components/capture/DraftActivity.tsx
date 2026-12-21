import { useEffect, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, { Easing, FadeInDown, useAnimatedStyle, useReducedMotion, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';
import type { DraftActivity, DraftTurn, MealCaptureStage } from '../../../ai';
import type { ActiveCaptureState } from '../../../app/AppRuntimeContext';
import { hapticSelection } from '../../haptics';
import { colors, fontFace, radius, tabularNums } from '../../tokens';
import { DoopIcon } from '../DoopIcons';
import { energyValue, number } from '../primitives';

type Unit = 'kcal' | 'kJ';
type SearchRow = Extract<DraftActivity, { kind: 'search' }>['rows'][number];
const labels: Record<MealCaptureStage, string> = {
  extracting: 'Waiting for AI',
  matching: 'Searching foods',
  calculating: 'Calculating portions',
  verifying: 'Checking draft',
};

// Spin through actual returned candidates only. The leading hit is a suggestion
// until set_draft selects a record, so keep the match count alongside it.
function MatchReel({ row, index, live }: { row: SearchRow; index: number; live: boolean }) {
  const reduced = useReducedMotion();
  const names = row.candidates?.slice(0, 4).reverse() ?? [];
  const lines = [row.query, ...names];
  const offset = useSharedValue(0);
  const animate = live && !reduced;
  const distance = names.length * 23;
  const count = row.candidates?.length;
  const results = count === undefined ? '…' : count === 0 ? 'No matches' : count === 1 ? '1 match' : count + ' matches';
  useEffect(() => {
    if (!animate || !distance) return;
    offset.set(withDelay(Math.min(index, 5) * 55, withTiming(-distance, { duration: 390, easing: Easing.out(Easing.cubic) })));
  }, [animate, distance, index, offset]);
  const style = useAnimatedStyle(() => ({ transform: [{ translateY: offset.value }] }));
  return (
    <View style={styles.row} accessible accessibilityLabel={lines.at(-1) + ', ' + results}>
      <View style={styles.window}>
        <Animated.View style={animate ? style : undefined}>
          {(animate ? lines : lines.slice(-1)).map((line, i) => (
            <Text key={i} numberOfLines={1} style={styles.hit}>{line}</Text>
          ))}
        </Animated.View>
      </View>
      <Text style={styles.meta}>{results}</Text>
    </View>
  );
}

function Trace({ activity, unit, live = false }: { activity: DraftActivity[]; unit: Unit; live?: boolean }) {
  const reduced = useReducedMotion();
  return activity.map((event, i) => (
    <Animated.View key={i} {...(live && !reduced ? { entering: FadeInDown.duration(160) } : {})} style={styles.trace}>
      <View style={styles.row}>
        <DoopIcon name={event.kind === 'search' ? 'search' : event.kind === 'calculate' ? 'scale' : 'check'}
          size={15} color={event.kind === 'verify' ? colors.success : colors.accent} />
        <Text style={styles.label}>{event.kind === 'search' ? 'Food search' : event.kind === 'calculate' ? 'Portions' : 'Checked'}</Text>
        <Text style={styles.meta}>
          {event.kind === 'calculate' ? number(energyValue(event.kcal, unit)) + ' ' + unit :
            event.kind === 'verify' ? event.count + (event.count === 1 ? ' item' : ' items') : ''}
        </Text>
      </View>
      {event.kind === 'search' && event.rows.map((row, index) => (
        <MatchReel key={index} row={row} index={index} live={live} />
      ))}
      {event.kind === 'calculate' && <Text style={styles.detail}>{event.foods.join(' · ')}</Text>}
    </Animated.View>
  ));
}

function Prompt({ text }: { text: string }) {
  return text.trim() ? <Text selectable style={styles.prompt}>{text}</Text> : null;
}

export function Turn({ turn, unit }: { turn: DraftTurn; unit: Unit }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={styles.group}>
      <Prompt text={turn.text} />
      {!!turn.activity.length && (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
          onPress={() => setOpen(!open)} style={styles.row} hitSlop={6}>
          <DoopIcon name={open ? 'chevronDown' : 'chevronRight'} size={14} color={colors.muted} />
          <Text style={styles.meta}>{turn.activity.length} {turn.activity.length === 1 ? 'step' : 'steps'}</Text>
        </Pressable>
      )}
      {open && <Trace activity={turn.activity} unit={unit} />}
    </View>
  );
}

function LiveStatus({ capture }: { capture: ActiveCaptureState }) {
  const reduced = useReducedMotion();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), reduced ? 1000 : 150);
    return () => clearInterval(timer);
  }, [reduced]);
  const elapsed = Math.max(0, now - capture.started);
  return (
    <View style={styles.row}>
      <Text accessible={false} style={styles.star}>{reduced ? '✳' : '✢✳✶✻✽✶'[Math.floor(elapsed / 150) % 6]}</Text>
      <Text accessibilityLiveRegion="polite" style={styles.label}>{labels[capture.stage]}</Text>
      <Text style={styles.meta}>{Math.floor(elapsed / 1000)}s</Text>
    </View>
  );
}

export interface AICaptureLoadingCardProps {
  capture: ActiveCaptureState;
  unit: Unit;
  onCancel?: () => void;
}
export function AICaptureLoadingCard({ capture, unit, onCancel }: AICaptureLoadingCardProps) {
  const reduced = useReducedMotion();
  const last = capture.activity.at(-1);
  const settled = last?.kind === 'search' && last.rows.every(row => row.candidates !== null);
  useEffect(() => { if (settled && !reduced) hapticSelection(); }, [settled, reduced]);
  return (
    <View style={styles.group}>
      {onCancel && <Pressable accessibilityRole="button" style={styles.cancel} onPress={onCancel}><Text style={styles.meta}>Cancel</Text></Pressable>}
      {capture.imageDataUrl && <Image source={{ uri: capture.imageDataUrl }} accessibilityLabel="Meal photo" style={styles.photo} />}
      <Prompt text={capture.text} />
      <Trace activity={capture.activity} unit={unit} live />
      <LiveStatus capture={capture} />
    </View>
  );
}

const styles = StyleSheet.create({
  group: { gap: 9, paddingVertical: 6 },
  photo: { width: 58, height: 58, borderRadius: radius.r12, alignSelf: 'flex-end' },
  prompt: { ...fontFace(), fontSize: 15, lineHeight: 22, color: colors.ink, maxWidth: '92%', alignSelf: 'flex-end', backgroundColor: colors.raised, borderRadius: radius.r16, paddingHorizontal: 14, paddingVertical: 10 },
  trace: { paddingLeft: 12, paddingVertical: 4, borderLeftWidth: 2, borderColor: colors.border, gap: 4 },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 25, gap: 8 },
  star: { color: colors.accent, fontSize: 20, width: 22, textAlign: 'center' },
  label: { ...fontFace('semibold'), color: colors.ink, fontSize: 14, flex: 1 },
  meta: { ...fontFace('semibold'), ...tabularNums, fontSize: 12, color: colors.muted },
  detail: { ...fontFace(), fontSize: 13, color: colors.muted },
  window: { height: 23, overflow: 'hidden', flex: 1 },
  hit: { ...fontFace(), fontSize: 14, height: 23, lineHeight: 23, color: colors.ink },
  cancel: { alignSelf: 'flex-end', padding: 10 },
});
