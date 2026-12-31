import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';
import type { DiaryEntrySnapshot, GoalPeriod, NutrientAggregate } from '../../domain';
import { useAction, useAppRuntime, usePreferences, useUndoAction } from '../../app/AppRuntimeContext';
import { MEALS } from '../../app/controller';
import { hapticLight, hapticSelection, hapticWarning } from '../haptics';
import { colors, fontFace, macroColors, radius, tabularNums } from '../tokens';
import { AnchoredPopover, EntryEditPopover, measurePopoverAnchor, type PopoverAnchor } from './doop/HistoryControls';
import { DiaryCounter, MealConfirmation, MealLight, useDiaryFeedback } from './DiaryFeedback';
import { RevealPanel } from './doop/Motion';
import { DraggableEntryRow, MealDropBadge, MealDropHighlight, mealDropStyles, useMealEntryDrag } from './gestures';
import { DoopIcon, mealDaypartGlyph } from './DoopIcons';
import { formatQuantityLabel } from './customUnitMath';
import { energyValue, ErrorMessage, number } from './primitives';

export function MacroRow({ totals, goal }: { totals: NutrientAggregate; goal?: GoalPeriod | null }) {
  const previous = useDiaryFeedback()?.previous.totals.nutrients;
  return <View style={styles.macros}>{([
    ['Protein', 'protein_g', macroColors.protein], ['Carbs', 'carbs_g', macroColors.carbs],
    ['Fat', 'fat_g', macroColors.fat], ['Fiber', 'fiber_g', colors.muted],
  ] as const).map(([label, key, color], index) => <View key={key} style={styles.macro}>
    <View style={styles.macroHeading}><View style={[styles.dot, { backgroundColor: color }]} /><Text style={styles.macroLabel}>{label}</Text></View>
    <View accessible style={styles.reading}>
      <DiaryCounter value={totals.nutrients?.[key]} previous={previous?.[key]} style={styles.macroValue} tint={color} delay={175 + index * 45} />
      <Text style={styles.macroTarget}>{goal?.[key] != null ? `/${number(goal[key])} g` : ' g'}</Text>
    </View>
    {key === 'fiber_g' && totals.unknownCount[key] > 0 && <Text style={styles.partial}>· partial</Text>}
  </View>)}</View>;
}

export function Budget({ totals, goal, leadMetric = 'calories', waterMl = 0 }: {
  totals: NutrientAggregate; goal: GoalPeriod | null; leadMetric?: 'calories' | 'protein' | 'fiber' | 'water'; waterMl?: number;
}) {
  const unit = usePreferences().value?.energyUnit ?? 'kcal';
  const reducedMotion = useReducedMotion();
  const target = goal?.target_kcal;
  const consumed = totals.nutrients?.kcal ?? 0;
  const previous = useDiaryFeedback()?.previous.totals.nutrients;
  const leadValue = (nutrients: NutrientAggregate['nutrients'] | undefined) => {
    if (leadMetric === 'water') return waterMl;
    if (leadMetric === 'protein') return nutrients?.protein_g;
    if (leadMetric === 'fiber') return nutrients?.fiber_g;
    return energyValue(target != null ? target - (nutrients?.kcal ?? 0) : nutrients?.kcal, unit);
  };
  const suffix = leadMetric === 'calories' ? `${unit}${target != null ? ' left' : ''}` : leadMetric === 'water' ? 'ml water' : leadMetric === 'protein' ? 'g protein' : 'g fiber';

  const hasTarget = target != null && target > 0;
  const targetRatio = hasTarget ? Math.min(1, Math.max(0, consumed / target)) : 0;
  const fillProgress = useSharedValue(targetRatio);

  useEffect(() => {
    if (reducedMotion) fillProgress.set(targetRatio);
    else fillProgress.set(withTiming(targetRatio, { duration: 480, easing: Easing.bezier(0.32, 0, 0.18, 1) }));
  }, [fillProgress, reducedMotion, targetRatio]);

  const fillStyle = useAnimatedStyle(() => ({
    width: `${fillProgress.value * 100}%`,
  }));

  return <View style={styles.budget}>
    <View style={styles.budgetHeading}>
      <View style={styles.budgetLeft}>
        <DiaryCounter value={leadValue(totals.nutrients)} previous={leadValue(previous)} style={styles.hero} />
        <Text style={styles.budgetUnit}>{suffix}</Text>
      </View>
      <View accessible style={styles.reading}>
        <DiaryCounter value={energyValue(totals.nutrients?.kcal, unit)} previous={energyValue(previous?.kcal, unit)} style={styles.budgetRatio} />
        <Text style={styles.budgetRatio}>{target != null ? ` / ${number(energyValue(target, unit))}` : ` ${unit} logged`}</Text>
      </View>
    </View>
    {hasTarget ? (
      <View accessibilityRole="progressbar" accessibilityLabel="Daily energy" accessibilityValue={{ min: 0, max: target, now: consumed }} style={styles.track}>
        <Animated.View style={[styles.fill, { backgroundColor: consumed > target ? colors.warning : colors.accent }, fillStyle]} />
      </View>
    ) : (
      <View accessibilityRole="progressbar" accessibilityLabel={consumed > 0 ? 'Logged macro balance' : 'Daily energy progress'} accessibilityValue={{ min: 0, max: Math.max(1, Math.round(consumed)), now: Math.round(consumed) }} style={styles.track}>
        <MacroBalance nutrients={totals.nutrients} reducedMotion={reducedMotion} />
      </View>
    )}
    <View style={styles.macroDivider}><MacroRow totals={totals} goal={goal} /></View>
  </View>;
}

function MacroBalance({ nutrients, reducedMotion }: { nutrients: NutrientAggregate['nutrients']; reducedMotion: boolean }) {
  const protein = Math.max(0, nutrients?.protein_g ?? 0) * 4;
  const carbs = Math.max(0, nutrients?.carbs_g ?? 0) * 4;
  const fat = Math.max(0, nutrients?.fat_g ?? 0) * 9;
  const energy = protein + carbs + fat;
  const hasEnergy = energy > 0;
  const scale = useSharedValue(hasEnergy ? 1 : 0);
  const proteinGrow = useSharedValue(protein);
  const carbsGrow = useSharedValue(carbs);
  const fatGrow = useSharedValue(fat);
  const hadEnergy = useRef(hasEnergy);

  useEffect(() => {
    const easing = Easing.out(Easing.cubic);
    if (reducedMotion) {
      scale.set(hasEnergy ? 1 : 0);
      proteinGrow.set(protein);
      carbsGrow.set(carbs);
      fatGrow.set(fat);
    } else {
      scale.set(withTiming(hasEnergy ? 1 : 0, { duration: 440, easing }));
      if (hasEnergy) {
        if (!hadEnergy.current) {
          proteinGrow.set(protein);
          carbsGrow.set(carbs);
          fatGrow.set(fat);
        } else {
          proteinGrow.set(withTiming(protein, { duration: 440, easing }));
          carbsGrow.set(withTiming(carbs, { duration: 440, easing }));
          fatGrow.set(withTiming(fat, { duration: 440, easing }));
        }
      }
    }
    hadEnergy.current = hasEnergy;
  }, [carbs, carbsGrow, fat, fatGrow, hasEnergy, protein, proteinGrow, reducedMotion, scale]);

  const motion = useAnimatedStyle(() => ({ transform: [{ scaleX: scale.value }] }));
  const proteinStyle = useAnimatedStyle(() => ({ flexGrow: proteinGrow.value }));
  const carbStyle = useAnimatedStyle(() => ({
    flexGrow: carbsGrow.value,
    marginLeft: carbsGrow.value > 0.01 && proteinGrow.value > 0.01 ? 1.5 : 0,
  }));
  const fatStyle = useAnimatedStyle(() => ({
    flexGrow: fatGrow.value,
    marginLeft: fatGrow.value > 0.01 && (proteinGrow.value > 0.01 || carbsGrow.value > 0.01) ? 1.5 : 0,
  }));

  if (!energy && nutrients?.kcal) return <View style={[styles.fill, { width: '100%', backgroundColor: colors.accent }]} />;
  return <Animated.View style={[styles.balance, motion]}>
    <Animated.View style={[styles.macroSegment, { backgroundColor: macroColors.protein }, proteinStyle]} />
    <Animated.View style={[styles.macroSegment, { backgroundColor: macroColors.carbs }, carbStyle]} />
    <Animated.View style={[styles.macroSegment, { backgroundColor: macroColors.fat }, fatStyle]} />
  </Animated.View>;
}

export interface MealRailShellProps {
  meal: string;
  logged: boolean;
  kcal: number;
  unit: 'kcal' | 'kJ';
  hasNext: boolean;
  nextLogged: boolean;
  accessibilityLabel: string;
  accessibilityHint?: string | undefined;
  accessibilityExpanded?: boolean | undefined;
  subtitle?: ReactNode | undefined;
  onPressHeader: (node: ComponentRef<typeof View> | null) => void;
  onLongPressHeader?: (() => void) | undefined;
  dragEntry?: DiaryEntrySnapshot | null | undefined;
  dragDisabled?: boolean | undefined;
  ending: ReactNode;
  children?: ReactNode | undefined;
}

/** Shared Doop icon-rail meal section shell used by both Today and History tabs. */
export function MealRailShell({
  meal,
  logged,
  kcal,
  unit,
  hasNext,
  nextLogged,
  accessibilityLabel,
  accessibilityHint,
  accessibilityExpanded,
  subtitle,
  onPressHeader,
  onLongPressHeader,
  dragEntry,
  dragDisabled = false,
  ending,
  children,
}: MealRailShellProps) {
  const drag = useMealEntryDrag();
  const headerRef = useRef<ComponentRef<typeof View> | null>(null);
  const isDropEligible = Boolean(drag?.isDragging && drag.draggingFromMeal && drag.draggingFromMeal !== meal);
  const isDropHovered = isDropEligible && drag?.hoveredMeal === meal;
  const isLanded = drag?.recentlyDroppedMeal === meal;
  const dropState = isDropHovered ? 'hovered' : isDropEligible ? 'eligible' : isLanded ? 'landed' : 'none';

  const feedback = useDiaryFeedback();
  const updated = feedback && feedback.meals.has(meal);
  const priorEntries = updated ? feedback.previous.day?.entries.filter(entry => entry.meal === meal && entry.draft_state === 'confirmed') : null;
  const priorKcal = priorEntries?.length ? priorEntries.reduce((sum, entry) => sum + entry.nutrients.kcal, 0) : null;

  const headerBody = (
    <Pressable
      ref={headerRef}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={accessibilityExpanded === undefined ? undefined : { expanded: accessibilityExpanded }}
      onLongPress={onLongPressHeader}
      onPress={() => {
        if (drag?.shouldSuppressTap()) return;
        onPressHeader(headerRef.current);
      }}
      style={styles.mealBody}
    >
      {updated && <MealLight clock={feedback.clock} />}
      <View style={[styles.node, !logged && styles.emptyNode, isDropHovered && mealDropStyles.iconWellHovered]}>
        {updated && <MealConfirmation clock={feedback.clock} />}
        <DoopIcon name={mealDaypartGlyph(meal)} size={27} color={isDropHovered ? colors.accent : logged ? colors.ink : colors.muted} />
      </View>
      <View style={styles.mealCopy}>
        <Text numberOfLines={1} style={styles.mealName}>{meal}</Text>
        {subtitle}
      </View>
      {updated
        ? <DiaryCounter value={energyValue(kcal, unit)} previous={energyValue(priorKcal, unit)} style={styles.mealKcal} delay={20} />
        : <Text style={[styles.mealKcal, !logged && { color: colors.muted }]}>{logged ? number(energyValue(kcal, unit)) : '—'}</Text>}
    </Pressable>
  );

  return (
    <View ref={drag?.registerDropZone(meal)} collapsable={false}>
      <MealDropHighlight state={dropState} />
      {hasNext && <View pointerEvents="none" style={[styles.rail, { backgroundColor: logged && nextLogged ? colors.accent : colors.hairline }]} />}
      <View style={styles.mealRow}>
        {dragEntry ? (
          <DraggableEntryRow entry={dragEntry} sourceMeal={meal} disabled={dragDisabled} style={styles.mealBodyWrap}>
            {headerBody}
          </DraggableEntryRow>
        ) : (
          headerBody
        )}
        {isDropEligible ? <MealDropBadge active={isDropHovered} /> : ending}
      </View>
      {children}
    </View>
  );
}

/** The rail stays behind the icon wells while details expand in the same flow. */
export function TodayMealRow({
  meal,
  entries,
  ending,
  hasNext,
  nextLogged,
  expanded: controlledExpanded,
  onExpandedChange,
  children,
}: {
  meal: string;
  entries: DiaryEntrySnapshot[];
  ending: ReactNode;
  hasNext: boolean;
  nextLogged: boolean;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  children?: ReactNode;
}) {
  const { controller } = useAppRuntime();
  const action = useAction();
  const preferences = usePreferences();
  const unit = preferences.value?.energyUnit ?? 'kcal';
  const configuredMeals = preferences.value?.mealSections ?? [...MEALS];
  const drag = useMealEntryDrag();
  const [localExpanded, setLocalExpanded] = useState(false);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [editAnchor, setEditAnchor] = useState<PopoverAnchor | null>(null);
  const logged = entries.length > 0;
  const expanded = (controlledExpanded ?? localExpanded) && logged;
  const setExpanded = (next: boolean) => {
    if (onExpandedChange) onExpandedChange(next);
    else setLocalExpanded(next);
  };
  const latest = entries[entries.length - 1];
  const kcal = entries.reduce((total, entry) => total + entry.nutrients.kcal, 0);
  const singleEntry = !expanded && entries.length === 1 ? entries[0] : null;
  const activeEntry = entries.find(item => item.id === editingEntryId) ?? null;

  const closeEditor = () => setEditAnchor(null);

  return (
    <MealRailShell
      meal={meal}
      logged={logged}
      kcal={kcal}
      unit={unit}
      hasNext={hasNext}
      nextLogged={nextLogged}
      accessibilityLabel={`${meal}, ${logged ? `${number(energyValue(kcal, unit))} ${unit}, ${entries.length} entries. Show details` : 'no entries'}`}
      accessibilityHint={singleEntry ? 'Tap to expand, or hold and drag to move to another meal' : logged ? 'Tap to expand entries' : undefined}
      accessibilityExpanded={expanded}
      subtitle={latest ? (
        <View style={styles.previewRow}>
          <Text numberOfLines={1} style={styles.preview}>{latest.food.name}</Text>
          {entries.length > 1 && <Text style={styles.previewMore}>· {entries.length - 1} more</Text>}
        </View>
      ) : undefined}
      dragEntry={singleEntry}
      dragDisabled={action.busy}
      onLongPressHeader={!expanded && entries.length > 1 ? () => {
        setExpanded(true);
        hapticSelection();
      } : undefined}
      onPressHeader={() => {
        if (logged) {
          hapticSelection();
          setExpanded(!expanded);
        }
      }}
      ending={ending}
    >
      <RevealPanel visible={expanded} direction="down" style={styles.entries}>
        {entries.map(entry => (
          <TodayEntryItem
            key={entry.id}
            entry={entry}
            meal={meal}
            unit={unit}
            busy={action.busy}
            isEditing={Boolean(editAnchor) && editingEntryId === entry.id}
            onEdit={(node) => {
              if (drag?.shouldSuppressTap()) return;
              measurePopoverAnchor(node, measured => {
                setEditingEntryId(entry.id);
                setEditAnchor(measured);
              });
            }}
            onDelete={() => {
              hapticWarning();
              void action.run(() => controller.deleteEntry(entry.id));
            }}
          />
        ))}
        <ErrorMessage message={action.error} />
      </RevealPanel>
      <AnchoredPopover anchor={activeEntry ? editAnchor : null} onClose={closeEditor} width={304} label="Edit entry">
        {activeEntry ? (
          <EntryEditPopover
            entry={activeEntry}
            meals={configuredMeals}
            energyUnit={unit}
            busy={action.busy}
            onUpdateQuantity={quantity => void action.run(() => controller.updateEntryQuantity(activeEntry, quantity))}
            onMoveMeal={destination => void action.run(async () => {
              if (destination !== activeEntry.meal) await controller.moveEntries([activeEntry.id], activeEntry.date, destination);
              closeEditor();
            })}
            onRemove={() => void action.run(async () => {
              await controller.deleteEntry(activeEntry.id);
              closeEditor();
              setEditingEntryId(null);
            })}
          />
        ) : null}
      </AnchoredPopover>
      {children}
    </MealRailShell>
  );
}

function TodayEntryItem({
  entry,
  meal,
  unit,
  busy,
  isEditing,
  onEdit,
  onDelete,
}: {
  entry: DiaryEntrySnapshot;
  meal: string;
  unit: 'kcal' | 'kJ';
  busy: boolean;
  isEditing: boolean;
  onEdit: (node: ComponentRef<typeof View> | null) => void;
  onDelete: () => void;
}) {
  const rowRef = useRef<ComponentRef<typeof View> | null>(null);
  return (
    <DraggableEntryRow entry={entry} sourceMeal={meal} disabled={busy || isEditing} style={styles.entry}>
      <View ref={rowRef} collapsable={false} style={styles.entryLine}>
        <View style={styles.dragGrip} accessible={false}>
          <DoopIcon name="grip" size={14} color={colors.muted} />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Edit ${entry.food.name}`}
          accessibilityHint="Tap to edit, or hold and drag to move to another meal"
          accessibilityState={{ expanded: isEditing }}
          style={styles.entryCopy}
          onPress={() => onEdit(rowRef.current)}
        >
          <Text style={styles.entryName}>{entry.food.name}</Text>
          <Text style={styles.preview}>{formatQuantityLabel(entry.quantity)}</Text>
        </Pressable>
        <Text style={styles.entryName}>{number(energyValue(entry.nutrients.kcal, unit))}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Delete ${entry.food.name}`}
          disabled={busy}
          onPress={onDelete}
          style={styles.iconButton}
        >
          <DoopIcon name="close" size={15} color={colors.muted} />
        </Pressable>
      </View>
    </DraggableEntryRow>
  );
}

function DraftReceipt({ logged, meal }: { logged: DiaryEntrySnapshot[]; meal: string | undefined }) {
  const unit = usePreferences().value?.energyUnit ?? 'kcal';
  const total = logged.reduce((sum, entry) => sum + entry.nutrients.kcal, 0);
  const estimated = logged.some(entry => entry.portion_certainty === 'estimated' || entry.provenance_kind === 'ai_estimate');
  return <>
    <DoopIcon name="check" color={colors.success} size={18} />
    <View style={{ flex: 1, paddingVertical: 9, gap: 2 }}>
      <Text style={styles.stamp}>{meal} logged · {estimated ? '~' : ''}{number(energyValue(total, unit))} {unit}</Text>
      <Text style={styles.receiptItems} numberOfLines={1}>{logged.map(entry => entry.food.name).join(' · ')}</Text>
    </View>
  </>;
}

export function UndoToast({ diaryDate }: { diaryDate?: string }) {
  const { controller } = useAppRuntime();
  const [busyFor, setBusyFor] = useState<object | null>(null);
  const [errorFor, setErrorFor] = useState<{ action: object; message: string } | null>(null);
  const action = useUndoAction();
  const [shown, setShown] = useState<typeof action>(null);
  // Let the ring finish before the toast covers the bottom meal on compact screens.
  const wait = !!diaryDate && action?.kind === 'add' && action.date === diaryDate;
  const reduced = useReducedMotion();
  if (!wait && shown !== null) setShown(null);
  useEffect(() => {
    if (!wait || reduced) return;
    const timer = setTimeout(() => setShown(action), 450);
    return () => clearTimeout(timer);
  }, [action, reduced, wait]);
  const undo = wait && !reduced && shown !== action ? null : action;
  const logged = undo?.draftEntries;
  const busy = undo !== null && busyFor === undo;
  const error = undo !== null && errorFor?.action === undo ? errorFor.message : null;
  const handleUndo = () => {
    if (!undo || busyFor === undo) return;
    hapticLight();
    setBusyFor(undo);
    setErrorFor(current => (current?.action === undo ? null : current));
    void controller.undo(undo)
      .catch(reason => setErrorFor({ action: undo, message: reason instanceof Error ? reason.message : String(reason) }))
      .finally(() => setBusyFor(current => (current === undo ? null : current)));
  };
  return <RevealPanel visible={!!undo} direction="up">
    {undo ? <View style={[styles.undo, logged && styles.receipt]}><View accessibilityLiveRegion="polite" style={styles.undoLine}>
      {logged ? <DraftReceipt logged={logged} meal={undo.meal} /> : <Text numberOfLines={1} style={[styles.entryName, { flex: 1 }]}>{undo.label}</Text>}
      <Pressable accessibilityRole="button" accessibilityLabel={`Undo: ${undo.label}`} disabled={busy} onPress={handleUndo} style={styles.iconButton}><DoopIcon name="undo" color={colors.accent} size={17} /></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Dismiss undo" onPress={() => controller.dismissUndo(undo)} style={styles.iconButton}><DoopIcon name="close" color={colors.muted} size={15} /></Pressable>
    </View><ErrorMessage message={error} /></View> : null}
  </RevealPanel>;
}

const styles = StyleSheet.create({
  budget: { paddingTop: 4 },
  budgetHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  reading: { flexDirection: 'row', alignItems: 'baseline', flexWrap: 'wrap' },
  budgetLeft: { flexDirection: 'row', alignItems: 'baseline', gap: 4 },
  hero: { ...fontFace('extrabold'), fontVariant: [...tabularNums.fontVariant], fontSize: 48, lineHeight: 58, letterSpacing: -1.5, color: colors.ink },
  budgetUnit: { ...fontFace('medium'), fontSize: 13, color: colors.muted },
  budgetRatio: { ...fontFace('semibold'), fontVariant: [...tabularNums.fontVariant], fontSize: 13, color: colors.muted },
  track: { height: 8, borderRadius: radius.full, overflow: 'hidden', backgroundColor: colors.track, marginTop: 8 },
  balance: { flex: 1, flexDirection: 'row', transformOrigin: 'left center' },
  macroSegment: { height: '100%' },
  fill: { height: '100%', borderRadius: radius.full },
  macroDivider: { marginTop: 16, paddingTop: 12, borderTopWidth: 1, borderTopColor: colors.hairline },
  macros: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  macro: { flex: 1, minWidth: 0, gap: 4 },
  macroHeading: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  macroLabel: { ...fontFace('semibold'), fontSize: 12, color: colors.muted },
  macroValue: { ...fontFace('bold'), fontVariant: [...tabularNums.fontVariant], fontSize: 18, lineHeight: 22, color: colors.ink, letterSpacing: -0.3 },
  macroTarget: { ...fontFace('medium'), fontSize: 12, color: colors.muted, letterSpacing: 0 },
  partial: { ...fontFace('semibold'), fontSize: 10, color: colors.muted },
  rail: { position: 'absolute', left: 19.25, top: 53, bottom: -13, width: 1.5 },
  mealRow: { height: 66, flexDirection: 'row', alignItems: 'center', gap: 12 },
  mealBodyWrap: { flex: 1, minWidth: 0, height: '100%' },
  mealBody: { flex: 1, minWidth: 0, height: '100%', flexDirection: 'row', alignItems: 'center', gap: 12 },
  node: { width: 40, height: 40, borderRadius: radius.r20, borderWidth: 1, borderStyle: 'solid', borderColor: colors.border, backgroundColor: colors.well, alignItems: 'center', justifyContent: 'center' },
  emptyNode: { backgroundColor: colors.ground, borderWidth: 1.5, borderStyle: 'dashed', borderColor: 'rgba(122,162,247,0.45)' },
  mealCopy: { flex: 1, minWidth: 0, gap: 1 },
  mealName: { ...fontFace('semibold'), fontSize: 16, lineHeight: 20, letterSpacing: -0.16, color: colors.ink },
  previewRow: { flexDirection: 'row', alignItems: 'baseline', gap: 4 },
  preview: { ...fontFace('medium'), fontSize: 12, lineHeight: 16, color: colors.muted, flexShrink: 1 },
  previewMore: { ...fontFace('medium'), fontSize: 12, lineHeight: 16, color: colors.muted },
  mealKcal: { ...fontFace('bold'), fontVariant: [...tabularNums.fontVariant], fontSize: 24, lineHeight: 34, letterSpacing: -0.48, color: colors.ink, textAlign: 'right', minWidth: 48 },
  entries: { marginLeft: 52 },
  entry: { borderTopWidth: 1, borderTopColor: colors.hairline },
  entryLine: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 48 },
  dragGrip: { width: 16, alignItems: 'center', justifyContent: 'center', opacity: 0.65 },
  entryCopy: { flex: 1, paddingVertical: 8 },
  entryName: { ...fontFace('semibold'), fontSize: 13, color: colors.ink },
  iconButton: { width: 40, height: 44, alignItems: 'center', justifyContent: 'center' },
  undo: { borderRadius: radius.r12, backgroundColor: colors.surface, paddingLeft: 12 },
  receipt: { borderColor: colors.border, borderWidth: 1, backgroundColor: colors.surface },
  stamp: { ...fontFace('bold'), color: colors.success, ...tabularNums, fontSize: 13 },
  receiptItems: { ...fontFace(), color: colors.muted, fontSize: 12 },
  undoLine: { flexDirection: 'row', alignItems: 'center', gap: 4 },
});
