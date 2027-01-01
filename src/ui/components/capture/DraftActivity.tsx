import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Image, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import type { DraftActivity, DraftTurn, MealCaptureStage } from '../../../ai';
import type { ActiveCaptureState, CaptureOutcome } from '../../../app/AppRuntimeContext';
import { hapticLight, hapticMedium, hapticSelection } from '../../haptics';
import { colors, fontFace, radius, tabularNums } from '../../tokens';
import { DraftReveal, LockFlash, SpringPressable } from './DraftMotion';
import { emptyReelMotion, liveToolCount, reelMotion } from './draftLayoutMath';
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
  matching: 'Finding foods',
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
  const animate = live && !reduced;
  const [landed, setLanded] = useState(false);
  const reportedRef = useRef(false);
  const travel = useSharedValue(0);
  const done = ready && (!animate || landed);
  const notifyLocked = useCallback(() => {
    if (reportedRef.current) return;
    reportedRef.current = true;
    setLanded(true);
    if (animate && names.length) hapticMedium();
    onLocked?.();
  }, [animate, names.length, onLocked]);

  const hasMatches = names.length > 0;
  // Move a single short strip through the window. The repeated first row makes
  // every wrap seamless, including a brief pending-to-empty spin for zero-match calls.
  const cycle = !ready
    ? [row.query]
    : hasMatches
      ? [row.query, ...names.slice(0, 5).reverse()]
      : ['· · ·', row.query];
  const length = cycle.length;
  const { duration, steps } = ready && !hasMatches
    ? emptyReelMotion(index)
    : reelMotion(index, length);
  useEffect(() => {
    if (!animate || reportedRef.current) return;
    if (!ready) {
      travel.set(withRepeat(withTiming(1, { duration: 150, easing: Easing.linear }), -1));
      return () => cancelAnimation(travel);
    }
    if (length <= 1) {
      notifyLocked();
      return;
    }
    // Maintain speed through most of the run, then brake into the top match or empty label.
    travel.set(0);
    travel.set(withTiming(steps, { duration, easing: Easing.bezier(0.32, 0.4, 0.72, 1) }, finished => {
      if (finished) scheduleOnRN(notifyLocked);
    }));
    const tick = setTimeout(hapticSelection, Math.max(0, duration - 170));
    return () => {
      clearTimeout(tick);
      cancelAnimation(travel);
    };
  }, [animate, duration, length, notifyLocked, ready, steps, travel]);

  const reelStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: -(travel.value % length) * rowHeight }],
  }));
  const results = row.unavailable ? 'Unavailable' : !names.length ? 'No matches' : names.length === 1 ? '1 match' : names.length + ' matches';

  return (
    <Animated.View
      accessible
      accessibilityLabel={ready ? (names[0] ?? row.query) + ', ' + results : row.query}
      style={[
        styles.row,
        styles.slot,
        done ? (names.length ? styles.hit : styles.empty) : styles.spinning,
      ]}
    >
      {done && names.length > 0 ? (
        <DoopIcon name="check" size={14} color={colors.success} />
      ) : (
        <Text style={styles.glyph}>▸</Text>
      )}
      <View style={styles.window}>
        {done ? (
          <Text numberOfLines={1} style={[styles.candidate, styles.selected]}>{names[0] ?? row.query}</Text>
        ) : (
          <Animated.View style={reelStyle}>
            {[...cycle, cycle[0]!].map((line, i) => (
              <Text key={i} numberOfLines={1} style={styles.candidate}>{line}</Text>
            ))}
          </Animated.View>
        )}
      </View>
      <Text style={[styles.meta, { color: done ? (names.length ? colors.success : colors.muted) : colors.accent }]}>
        {done ? results : 'scanning'}
      </Text>
      {animate && landed && names.length > 0 && <LockFlash tint={colors.success} />}
    </Animated.View>
  );
}

function Tool({ event, unit, live, onSearchDone }: { event: DraftActivity; unit: Unit; live: boolean; onSearchDone?: (() => void) | undefined }) {
  const reduced = useReducedMotion();
  const [lockedCount, setLockedCount] = useState(0);
  const totalRows = event.kind === 'search' ? event.rows.length : 0;
  const searching = event.kind === 'search' && event.rows.some(row => row.candidates === null);
  const allReelsLanded = event.kind !== 'search' || !live || reduced || (!searching && lockedCount >= totalRows);
  const reported = useRef(false);
  useEffect(() => {
    if (!live || reduced || reported.current || !allReelsLanded) return;
    reported.current = true;
    if (event.kind === 'search') onSearchDone?.();
    else hapticLight();
  }, [allReelsLanded, event.kind, live, onSearchDone, reduced]);

  const handleReelLocked = useCallback(() => {
    setLockedCount(count => count + 1);
  }, []);

  const hits = event.kind === 'search' ? event.rows.reduce((n, row) => n + (row.candidates?.length ?? 0), 0) : 0;
  const unavailable = event.kind === 'search' && event.rows.some(row => row.unavailable);
  const name = event.kind === 'search'
    ? event.tool === 'search_open_food_facts' ? 'Open Food Facts' : (event.tool ?? 'catalog') + '(' + event.rows.length + ')'
    : event.kind === 'calculate'
      ? (event.tool ?? 'portions') + '()'
      : 'finalize_draft()';
  const n = event.kind === 'calculate' ? event.nutrients : null;
  const badge = event.kind === 'search'
    ? (!allReelsLanded ? `scanning ${totalRows}…` : unavailable ? 'unavailable' : hits + (hits === 1 ? ' hit' : ' hits'))
    : event.kind === 'calculate'
      ? (event.estimated ? '~' : '') + number(energyValue(n?.kcal, unit)) + ' ' + unit
      : event.count + (event.count === 1 ? ' item' : ' items');
  const active = event.kind === 'search' && !allReelsLanded;
  const dotColor = active ? colors.accent : unavailable ? colors.warning : colors.success;

  return (
    <DraftReveal enabled={live} duration={200}>
      <View style={styles.tool}>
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
      </View>
    </DraftReveal>
  );
}

function Trace({ activity, unit, live = false, onFinished }: {
  activity: DraftActivity[];
  unit: Unit;
  live?: boolean;
  onFinished?: (() => void) | undefined;
}) {
  const reduced = useReducedMotion();
  const [settled, setSettled] = useState(0);
  const onSearchDone = useCallback(() => setSettled(count => count + 1), []);
  const { pending, count } = live && !reduced
    ? liveToolCount(activity, settled)
    : { pending: false, count: activity.length };
  const opacity = useSharedValue(1);
  const style = useAnimatedStyle(() => ({ opacity: opacity.value }));
  useEffect(() => {
    if (!onFinished || pending) return;
    if (reduced) {
      onFinished();
      return;
    }
    opacity.set(withDelay(430, withTiming(0, { duration: 240 }, finished => {
      if (finished) scheduleOnRN(onFinished);
    })));
    return () => cancelAnimation(opacity);
  }, [onFinished, opacity, pending, reduced]);
  return (
    <Animated.View style={style}>
      {activity.slice(0, count).map((event, i) => (
        <Tool key={i} event={event} unit={unit} live={live} onSearchDone={onSearchDone} />
      ))}
    </Animated.View>
  );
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
        <DraftReveal duration={340}>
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
        </DraftReveal>
      )}
      {open && <DraftReveal><Trace activity={turn.activity} unit={unit} /></DraftReveal>}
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
                ? colors.accent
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

/** True when a failed capture has completed search rows that should finish spinning before showing the error. */
export function hasSettlingSearchReels(outcome: CaptureOutcome | null): boolean {
  return Boolean(
    outcome?.status === 'failed'
    && outcome.activity.some(event => event.kind === 'search' && event.rows.some(row => row.candidates !== null)),
  );
}

function finalizeSettlingActivity(activity: DraftActivity[]): DraftActivity[] {
  return activity.map(event => (
    event.kind === 'search' && event.rows.some(row => row.candidates === null)
      ? { ...event, rows: event.rows.map(row => (row.candidates === null ? { ...row, candidates: [] } : row)) }
      : event
  ));
}

export interface RetainedLiveCaptureResult {
  live: ActiveCaptureState | null;
  finishing: boolean;
  matchedOutcome: CaptureOutcome | null;
  started: number | undefined;
  release: () => void;
}

/**
 * Retains the live tool-activity view after capture succeeds or fails (when search
 * reels are queued) so every reel finishes spinning smoothly before handoff.
 * Explicit Stop (`status === 'cancelled'`) and Reduced Motion release immediately.
 */
export function useRetainedLiveCapture({
  capture,
  outcome,
  reduced,
  onReleased,
}: {
  capture: ActiveCaptureState | null;
  outcome: CaptureOutcome | null;
  reduced: boolean;
  onReleased?: ((outcome: CaptureOutcome | null) => void) | undefined;
}): RetainedLiveCaptureResult {
  const [run, setRun] = useState<{ started: number; latest: ActiveCaptureState } | null>(
    () => (capture ? { started: capture.started, latest: capture } : null),
  );
  if (capture && (run?.started !== capture.started || run.latest !== capture)) {
    setRun({ started: capture.started, latest: capture });
  }

  const matchedOutcome = !capture && run && outcome?.started === run.started ? outcome : null;
  const shouldRetain = Boolean(
    !capture
    && run
    && !reduced
    && matchedOutcome
    && (matchedOutcome.status === 'succeeded' || hasSettlingSearchReels(matchedOutcome)),
  );

  if (run && !capture && !shouldRetain) {
    setRun(null);
  }

  const retainedRun = shouldRetain ? run : null;
  const retainedActivity = shouldRetain && matchedOutcome ? matchedOutcome.activity : null;
  const live = useMemo(() => {
    if (capture) return capture;
    if (!retainedRun || !retainedActivity) return null;
    return { ...retainedRun.latest, activity: finalizeSettlingActivity(retainedActivity) };
  }, [capture, retainedActivity, retainedRun]);
  const finishing = Boolean(!capture && shouldRetain);
  const started = run?.started;
  const releasedStartedRef = useRef<number | null>(null);
  const onReleasedRef = useRef(onReleased);
  useEffect(() => {
    onReleasedRef.current = onReleased;
  }, [onReleased]);

  const release = useCallback(() => {
    if (started === undefined || releasedStartedRef.current === started) return;
    releasedStartedRef.current = started;
    setRun(current => (current?.started === started ? null : current));
    onReleasedRef.current?.(matchedOutcome);
  }, [matchedOutcome, started]);

  useEffect(() => {
    // Never strand a ready draft or error if the OS interrupts the reel animation.
    if (!finishing || !matchedOutcome) return;
    const searchCount = matchedOutcome.activity.filter(event => event.kind === 'search').length;
    const fallbackMs = Math.max(3200, searchCount * 3000 + 1200);
    const timeout = setTimeout(release, fallbackMs);
    return () => clearTimeout(timeout);
  }, [finishing, matchedOutcome, release]);

  return { live, finishing, matchedOutcome, started, release };
}

export interface AICaptureLoadingCardProps {
  capture: ActiveCaptureState;
  unit: Unit;
  onCancel?: (() => void) | undefined;
  onFinished?: (() => void) | undefined;
}
export function AICaptureLoadingCard({ capture, unit, onCancel, onFinished }: AICaptureLoadingCardProps) {
  return (
    <View style={styles.group}>
      {capture.imageDataUrl && (
        <DraftReveal><Image source={{ uri: capture.imageDataUrl }} accessibilityLabel="Meal photo" style={styles.photo} /></DraftReveal>
      )}
      {!!capture.text.trim() && <DraftReveal duration={300}><Prompt text={capture.text} /></DraftReveal>}
      <Trace activity={capture.activity} unit={unit} live onFinished={onFinished} />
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
    marginTop: 7,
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
