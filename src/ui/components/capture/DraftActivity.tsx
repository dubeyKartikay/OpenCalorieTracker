import { useCallback, useEffect, useRef, useState } from 'react';
import { Image, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, {
  Easing,
  FadeInDown,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import type { DraftActivity, DraftTurn, MealCaptureStage } from '../../../ai';
import type { ActiveCaptureState } from '../../../app/AppRuntimeContext';
import { hapticLight, hapticMedium, hapticSelection } from '../../haptics';
import { colors, fontFace, radius, tabularNums } from '../../tokens';
import { LockFlash, SpringPressable, useMicroShake } from './DraftMotion';
import { DoopIcon } from '../DoopIcons';
import { energyValue, number } from '../primitives';

type Unit = 'kcal' | 'kJ';
type SearchRow = Extract<DraftActivity, { kind: 'search' }>['rows'][number];
const rowHeight = 21;
const mono = Platform.OS === 'ios' ? 'Menlo' : 'monospace';
const verbs = [
  'Cooking',
  'Simmering',
  'Sizzling',
  'Whisking',
  'Seasoning',
  'Tasting',
  'Plating',
  'Marinating',
  'Caramelizing',
  'Noodling',
];
const stageLabels: Record<Exclude<MealCaptureStage, 'extracting'>, string> = {
  matching: 'Scanning packs',
  calculating: 'Crunching macros',
  verifying: 'Plating draft',
};
const starburstFrames = '✢✳✶✻✽✶';

function MatchReel({
  row,
  index,
  live,
  onLocked,
}: {
  row: SearchRow;
  index: number;
  live: boolean;
  onLocked?: () => void;
}) {
  const reduced = useReducedMotion();
  const names = row.candidates ?? [];
  const ready = row.candidates !== null;
  const spin = live && !reduced && ready && names.length > 0;
  const [landed, setLanded] = useState(!live || reduced);
  const reportedRef = useRef(false);

  const travel = useSharedValue(0);
  const pop = useSharedValue(1);
  const kickY = useSharedValue(0);
  const pulse = useSharedValue(1);

  const notifyLocked = useCallback(() => {
    if (reportedRef.current) return;
    reportedRef.current = true;
    setLanded(true);
    if (live) {
      hapticMedium();
      pop.set(
        withSequence(
          withTiming(0.97, { duration: 42 }),
          withTiming(1.028, { duration: 105, easing: Easing.out(Easing.cubic) }),
          withSpring(1, { damping: 14, stiffness: 360, mass: 0.65 }),
        ),
      );
      kickY.set(
        withSequence(
          withTiming(2.5, { duration: 42 }),
          withTiming(-1, { duration: 85 }),
          withSpring(0, { damping: 15, stiffness: 360, mass: 0.6 }),
        ),
      );
    }
    onLocked?.();
  }, [kickY, live, onLocked, pop]);

  // Subtle monochrome pulse while SQLite lookup is still in flight (candidates === null).
  useEffect(() => {
    if (!live || reduced || ready) {
      pulse.set(1);
      return;
    }
    pulse.set(
      withRepeat(
        withSequence(
          withTiming(0.35, { duration: 340, easing: Easing.inOut(Easing.quad) }),
          withTiming(1, { duration: 340, easing: Easing.inOut(Easing.quad) }),
        ),
        -1,
        false,
      ),
    );
  }, [live, pulse, ready, reduced]);

  // Cycle only the query and actual catalog hits (ending on the top hit).
  const cycles = [row.query, ...names.slice(0, 5).reverse()];
  const lines = spin ? [...cycles, ...cycles, ...cycles] : [names[0] ?? row.query];
  const distance = (lines.length - 1) * rowHeight;

  useEffect(() => {
    if (!ready) return;
    if (!spin) {
      if (!reportedRef.current) {
        reportedRef.current = true;
        setLanded(true);
        onLocked?.();
      }
      return;
    }
    const duration = 540 + Math.min(index, 5) * 170;
    // Tactile deceleration ticks while the drum spins toward its lock stop.
    const t1 = setTimeout(() => hapticSelection(), Math.round(duration * 0.34));
    const t2 = setTimeout(() => hapticSelection(), Math.round(duration * 0.68));
    travel.set(
      withTiming(1, { duration, easing: Easing.bezier(0.16, 0.78, 0.22, 1) }, finished => {
        if (finished) scheduleOnRN(notifyLocked);
      }),
    );
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [ready, spin, travel, index, notifyLocked, onLocked]);

  const reelStyle = useAnimatedStyle(() => ({ transform: [{ translateY: -distance * travel.value }] }));
  const rowStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: kickY.value }, { scale: pop.value }],
  }));
  const pulseStyle = useAnimatedStyle(() => ({ opacity: pulse.value }));

  const done = ready && (!spin || landed);
  const results = !names.length ? 'No matches' : names.length === 1 ? '1 match' : names.length + ' matches';

  return (
    <Animated.View
      accessible
      accessibilityLabel={ready ? (names[0] ?? row.query) + ', ' + results : row.query}
      style={[
        styles.row,
        styles.slot,
        done ? (names.length ? styles.hit : styles.empty) : styles.spinning,
        rowStyle,
      ]}
    >
      {done && names.length > 0 ? (
        <DoopIcon name="check" size={14} color={colors.success} />
      ) : (
        <Animated.Text style={[styles.glyph, pulseStyle]}>▸</Animated.Text>
      )}
      <View style={styles.window}>
        <Animated.View style={reelStyle}>
          {lines.map((line, i) => (
            <Text key={i} numberOfLines={1} style={[styles.candidate, done && styles.selected]}>
              {line}
            </Text>
          ))}
        </Animated.View>
      </View>
      <Text style={[styles.meta, { color: done ? (names.length ? colors.success : colors.muted) : colors.accent }]}>
        {done ? results : 'scanning'}
      </Text>
      {spin && landed && <LockFlash tint={colors.success} />}
    </Animated.View>
  );
}

function Tool({ event, unit, live }: { event: DraftActivity; unit: Unit; live: boolean }) {
  const reduced = useReducedMotion();
  const [lockedCount, setLockedCount] = useState(0);
  const totalRows = event.kind === 'search' ? event.rows.length : 0;
  const searching = event.kind === 'search' && event.rows.some(row => row.candidates === null);
  const allReelsLanded = event.kind !== 'search' || !live || reduced || (!searching && lockedCount >= totalRows);
  const prevLandedRef = useRef(allReelsLanded);
  const { animatedStyle: thumpStyle, triggerThump } = useMicroShake();

  useEffect(() => {
    if (!live || reduced) return;
    if (event.kind !== 'search') {
      hapticLight();
      triggerThump(0.75);
      return;
    }
    if (allReelsLanded && !prevLandedRef.current) {
      prevLandedRef.current = true;
      hapticMedium();
      triggerThump(0.9);
    }
  }, [allReelsLanded, event.kind, live, reduced, triggerThump]);

  const handleReelLocked = useCallback(() => {
    setLockedCount(count => count + 1);
  }, []);

  const hits = event.kind === 'search' ? event.rows.reduce((n, row) => n + (row.candidates?.length ?? 0), 0) : 0;
  const name = event.kind === 'search'
    ? (event.tool ?? 'catalog') + '(' + event.rows.length + ')'
    : event.kind === 'calculate'
      ? (event.tool ?? 'portions') + '()'
      : 'finalize_draft()';
  const n = event.kind === 'calculate' ? event.nutrients : null;
  const badge = event.kind === 'search'
    ? (!allReelsLanded ? `scanning ${totalRows}…` : hits + (hits === 1 ? ' hit' : ' hits'))
    : event.kind === 'calculate'
      ? (event.estimated ? '~' : '') + number(energyValue(n?.kcal, unit)) + ' ' + unit
      : event.count + (event.count === 1 ? ' item' : ' items');
  const active = event.kind === 'search' && !allReelsLanded;
  const dotColor = active ? colors.accent : colors.success;

  return (
    <Animated.View
      {...(live && !reduced ? { entering: FadeInDown.duration(200).easing(Easing.bezier(0.22, 1.3, 0.4, 1)) } : {})}
    >
      <Animated.View style={[styles.tool, thumpStyle]}>
        <View style={styles.row}>
          <View style={[styles.dot, { backgroundColor: dotColor }]} />
          <Text style={styles.toolName}>{name}</Text>
          <Text style={[styles.meta, styles.badge, { color: dotColor }]}>{badge}</Text>
        </View>
        {event.kind === 'search' && event.rows.map((row, index) => (
          <MatchReel key={index} row={row} index={index} live={live} onLocked={handleReelLocked} />
        ))}
        {event.kind === 'calculate' && (
          <View style={styles.chips}>
            <Text style={styles.chip}>{event.count} {event.count === 1 ? 'item' : 'items'}</Text>
            {n && (
              <Text style={styles.chip}>
                {number(n.protein_g, 1)}g P · {number(n.carbs_g, 1)}g C · {number(n.fat_g, 1)}g F
              </Text>
            )}
            {!!event.estimated && <Text style={[styles.chip, { color: colors.warning }]}>{event.estimated} estimated</Text>}
          </View>
        )}
        {event.kind === 'verify' && (
          <View style={styles.chips}>
            <Text style={[styles.chip, styles.chipOk]}>✓ verified</Text>
          </View>
        )}
        {live && !reduced && event.kind !== 'search' && <LockFlash tint={colors.success} />}
      </Animated.View>
    </Animated.View>
  );
}

function Trace({ activity, unit, live = false }: { activity: DraftActivity[]; unit: Unit; live?: boolean }) {
  return activity.map((event, i) => <Tool key={i} event={event} unit={unit} live={live} />);
}

function Prompt({ text }: { text: string }) {
  return text.trim() ? <Text selectable style={styles.prompt}>{text}</Text> : null;
}

export function Turn({ turn, unit }: { turn: DraftTurn; unit: Unit }) {
  const [open, setOpen] = useState(false);
  const calls = turn.activity.filter(event => event.kind === 'verify' || event.tool).length;
  const hits = turn.activity.reduce(
    (total, event) => (event.kind !== 'search'
      ? total
      : total + event.rows.reduce((n, row) => n + (row.candidates?.length ?? 0), 0)),
    0,
  );
  const summary = calls ? calls + (calls === 1 ? ' tool call' : ' tool calls') : 'Portions';
  return (
    <View style={styles.group}>
      <Prompt text={turn.text} />
      {!!turn.activity.length && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => {
            hapticSelection();
            setOpen(!open);
          }}
          style={({ pressed }) => [styles.row, styles.summary, pressed && styles.pressed]}
        >
          <Text style={styles.summaryStar}>✳</Text>
          <Text style={[styles.meta, styles.fill]}>
            {summary}{hits ? ' · ' + hits + (hits === 1 ? ' match' : ' matches') : ''} · {(turn.elapsedMs / 1000).toFixed(1)}s
          </Text>
          <DoopIcon name={open ? 'chevronDown' : 'chevronRight'} size={14} color={colors.muted} />
        </Pressable>
      )}
      {open && <Trace activity={turn.activity} unit={unit} />}
    </View>
  );
}

export function DraftStatus({ capture, onCancel }: { capture: ActiveCaptureState; onCancel: () => void }) {
  const reduced = useReducedMotion();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), reduced ? 1000 : 90);
    return () => clearInterval(timer);
  }, [reduced]);
  const elapsed = Math.max(0, now - capture.started);
  // Cooking verbs decorate a single provider wait. Only real pipeline events change the stage.
  const verb = capture.stage === 'extracting'
    ? verbs[reduced ? 0 : Math.floor(elapsed / 2600) % verbs.length]!
    : stageLabels[capture.stage];
  const label = verb + '…';
  const frame = Math.floor(elapsed / 90);
  const sweep = ((frame % 20) / 19) * (label.length + 8) - 4;

  return (
    <View style={[styles.row, styles.status]}>
      <View
        style={[styles.row, styles.fill]}
        accessible
        accessibilityLiveRegion="polite"
        accessibilityLabel={capture.stage === 'extracting' ? 'Cooking' : stageLabels[capture.stage]}
      >
        <Text style={styles.star}>{reduced ? '✳' : starburstFrames[frame % starburstFrames.length]}</Text>
        <Text style={styles.verb}>
          {reduced
            ? label
            : Array.from(label, (char, index) => {
              const distance = Math.abs(sweep - index);
              const color = distance < 0.9
                ? '#ffffff'
                : distance < 2.2
                  ? colors.ink
                  : colors.muted;
              return <Text key={index} style={{ color }}>{char}</Text>;
            })}
        </Text>
        <Text style={styles.meta}>{(elapsed / 1000).toFixed(reduced ? 0 : 1)}s</Text>
      </View>
      <SpringPressable
        accessibilityRole="button"
        accessibilityLabel="Stop drafting"
        onPress={() => { hapticSelection(); onCancel(); }}
        style={styles.stop}
      >
        <View style={styles.stopIcon} />
        <Text style={styles.stopLabel}>Stop</Text>
      </SpringPressable>
    </View>
  );
}

export interface AICaptureLoadingCardProps {
  capture: ActiveCaptureState;
  unit: Unit;
  onCancel?: () => void;
}
export function AICaptureLoadingCard({ capture, unit, onCancel }: AICaptureLoadingCardProps) {
  return (
    <View style={styles.group}>
      {capture.imageDataUrl && (
        <Image source={{ uri: capture.imageDataUrl }} accessibilityLabel="Meal photo" style={styles.photo} />
      )}
      <Prompt text={capture.text} />
      <Trace activity={capture.activity} unit={unit} live />
      {onCancel && <DraftStatus capture={capture} onCancel={onCancel} />}
    </View>
  );
}

const styles = StyleSheet.create({
  group: { gap: 7, paddingVertical: 6 },
  photo: { width: 58, height: 58, borderRadius: radius.r12, alignSelf: 'flex-end' },
  prompt: {
    ...fontFace(),
    fontSize: 15,
    lineHeight: 22,
    color: colors.ink,
    maxWidth: '92%',
    alignSelf: 'flex-end',
    backgroundColor: colors.raised,
    borderWidth: 1,
    borderColor: colors.hairline,
    borderRadius: radius.r16,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginBottom: 4,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  fill: { flex: 1 },
  summary: {
    minHeight: 40,
    backgroundColor: colors.surface,
    borderRadius: radius.r12,
    borderWidth: 1,
    borderColor: colors.hairline,
    paddingHorizontal: 11,
  },
  summaryStar: {
    fontFamily: mono,
    fontSize: 14,
    color: colors.success,
    width: 16,
    textAlign: 'center',
  },
  status: {
    paddingLeft: 12,
    paddingRight: 5,
    paddingVertical: 5,
    borderRadius: radius.r16,
    borderWidth: 1,
    backgroundColor: colors.surface,
    borderColor: colors.hairline,
  },
  star: {
    fontFamily: mono,
    color: colors.accent,
    fontSize: 17,
    width: 20,
    textAlign: 'center',
  },
  verb: { ...fontFace('bold'), color: colors.ink, fontSize: 13.5, flex: 1 },
  meta: { fontFamily: mono, ...tabularNums, fontSize: 11, color: colors.muted },
  tool: {
    gap: 6,
    overflow: 'hidden',
    borderWidth: 1,
    backgroundColor: colors.surface,
    borderColor: colors.hairline,
    borderRadius: radius.r12,
    paddingVertical: 9,
    paddingHorizontal: 10,
  },
  dot: { height: 6, width: 6, borderRadius: 3 },
  toolName: { fontFamily: mono, color: colors.ink, fontWeight: '700', fontSize: 12, flex: 1 },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
    backgroundColor: colors.raised,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 5 },
  chip: {
    fontFamily: mono,
    ...tabularNums,
    fontSize: 11,
    color: colors.muted,
    backgroundColor: colors.ground,
    borderColor: colors.hairline,
    borderWidth: 1,
    paddingHorizontal: 7,
    paddingVertical: 4,
    borderRadius: 6,
  },
  chipOk: {
    borderColor: colors.border,
    color: colors.success,
  },
  slot: {
    overflow: 'hidden',
    borderRadius: radius.r8,
    paddingHorizontal: 8,
    paddingVertical: 5,
    backgroundColor: colors.ground,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  spinning: { borderColor: colors.border },
  hit: { borderColor: colors.border, backgroundColor: colors.dock },
  empty: { borderColor: colors.hairline },
  glyph: { fontFamily: mono, fontSize: 12, color: colors.accent, width: 14, textAlign: 'center' },
  window: { height: rowHeight, overflow: 'hidden', flex: 1 },
  candidate: { fontFamily: mono, fontSize: 12, height: rowHeight, lineHeight: rowHeight, color: colors.muted },
  selected: { fontWeight: '700', color: colors.ink },
  stop: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7,
    minHeight: 44, paddingHorizontal: 14, borderRadius: radius.r12,
    backgroundColor: colors.raised, borderWidth: 1, borderColor: colors.border,
  },
  stopIcon: { width: 11, height: 11, borderRadius: 3, backgroundColor: colors.ink },
  stopLabel: { ...fontFace('bold'), color: colors.ink, fontSize: 13 },
  pressed: { opacity: 0.72 },
});
