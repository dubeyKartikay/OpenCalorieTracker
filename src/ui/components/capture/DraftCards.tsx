import { useEffect, useState, type ReactNode } from 'react';
import { Image, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  Extrapolation,
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import type { MealCaptureStage } from '../../../ai';
import type { NutrientProfile } from '../../../domain';
import { hapticLight, hapticSelection, hapticSuccess, hapticWarning } from '../../haptics';
import { colors, fontFace, radius, tabularNums } from '../../tokens';
import { DoopIcon, mealDaypartGlyph } from '../DoopIcons';
import { RevealPanel } from '../doop/Motion';
import { Button, energyValue, ErrorMessage, number, ui } from '../primitives';
import { RecipeHero } from '../recipes/MealParts';

export interface SparklePromptRowProps {
  summary: string;
  actionLabel?: string | undefined;
  onPress: () => void;
  busy?: boolean | undefined;
  disabled?: boolean | undefined;
}
export function SparklePromptRow({ summary, actionLabel = 'Log with AI', onPress, busy, disabled }: SparklePromptRowProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${actionLabel}: ${summary}`}
      accessibilityState={{ disabled: !!disabled || !!busy, busy: !!busy }}
      disabled={disabled || busy}
      onPress={() => { hapticLight(); onPress(); }}
      style={({ pressed }) => [styles.sparkleRow, pressed && styles.pressed]}
    >
      <DoopIcon name="sparkle" size={16} color={colors.accent} />
      <Text numberOfLines={1} style={styles.sparkleSummary}>{summary}</Text>
      <View style={styles.sparklePill}>
        <Text style={styles.sparklePillText}>{busy ? 'Working…' : actionLabel}</Text>
      </View>
    </Pressable>
  );
}

const CAPTURE_STAGE_ORDER: readonly MealCaptureStage[] = ['extracting', 'matching', 'calculating', 'verifying'];
const CAPTURE_STAGE_COPY: Record<MealCaptureStage, string> = {
  extracting: 'Reading your meal…',
  matching: 'Matching nutrition database…',
  calculating: 'Calculating portions & macros…',
  verifying: 'Reviewing foods and portions…',
};

export interface AICaptureLoadingCardProps {
  promptText: string;
  photoUri?: string | null | undefined;
  stage: MealCaptureStage;
  onCancel: () => void;
}

/** Calm dashed Doop thinking sheet shaped like the hairline-divided draft that replaces it. */
export function AICaptureLoadingCard({ promptText, photoUri, stage, onCancel }: AICaptureLoadingCardProps) {
  const reducedMotion = useReducedMotion();
  const pulse = useSharedValue(0);
  const sweep = useSharedValue(0);

  useEffect(() => {
    if (reducedMotion) {
      pulse.set(0.5);
      sweep.set(0.5);
      return;
    }
    pulse.set(
      withRepeat(
        withSequence(
          withTiming(1, { duration: 1100, easing: Easing.inOut(Easing.sin) }),
          withTiming(0, { duration: 1100, easing: Easing.inOut(Easing.sin) }),
        ),
        -1,
        false,
      ),
    );
    sweep.set(
      withRepeat(
        withTiming(1, { duration: 1400, easing: Easing.inOut(Easing.cubic) }),
        -1,
        false,
      ),
    );
    return () => {
      cancelAnimation(pulse);
      cancelAnimation(sweep);
    };
  }, [pulse, reducedMotion, sweep]);

  const cardGlowStyle = useAnimatedStyle(() => ({
    borderColor: `rgba(122, 162, 247, ${interpolate(pulse.value, [0, 1], [0.24, 0.56], Extrapolation.CLAMP)})`,
  }));

  const orbStyle = useAnimatedStyle(() => ({
    transform: [
      { scale: reducedMotion ? 1 : interpolate(pulse.value, [0, 1], [0.92, 1.08], Extrapolation.CLAMP) },
      { rotate: `${reducedMotion ? 0 : interpolate(pulse.value, [0, 1], [-8, 10], Extrapolation.CLAMP)}deg` },
    ],
  }));

  const skelAStyle = useAnimatedStyle(() => ({
    opacity: reducedMotion ? 0.65 : interpolate(pulse.value, [0, 1], [0.42, 0.92], Extrapolation.CLAMP),
  }));
  const skelBStyle = useAnimatedStyle(() => ({
    opacity: reducedMotion ? 0.65 : interpolate(pulse.value, [0, 0.5, 1], [0.68, 0.92, 0.45], Extrapolation.CLAMP),
  }));
  const skelCStyle = useAnimatedStyle(() => ({
    opacity: reducedMotion ? 0.65 : interpolate(pulse.value, [0, 1], [0.88, 0.42], Extrapolation.CLAMP),
  }));

  const activeBarStyle = useAnimatedStyle(() => ({
    opacity: reducedMotion ? 0.9 : interpolate(sweep.value, [0, 0.5, 1], [0.35, 1, 0.35], Extrapolation.CLAMP),
  }));

  const stageIndex = CAPTURE_STAGE_ORDER.indexOf(stage);
  const trimmedPrompt = promptText.trim();

  return (
    <Animated.View
      accessibilityRole="progressbar"
      accessibilityLabel={`Analyzing meal, ${CAPTURE_STAGE_COPY[stage]}`}
      style={[styles.loadingCard, cardGlowStyle]}
    >
      <View style={styles.loadingHead}>
        <View style={styles.loadingOrb}>
          <Animated.View style={orbStyle}>
            <DoopIcon name="sparkle" size={14} color={colors.accent} />
          </Animated.View>
        </View>
        <View style={styles.loadingHeadCopy}>
          <Text style={styles.loadingTitle}>Drafting meal</Text>
          <Text style={styles.loadingStage}>{CAPTURE_STAGE_COPY[stage]}</Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Cancel AI analysis"
          hitSlop={6}
          onPress={() => { hapticWarning(); onCancel(); }}
          style={({ pressed }) => [styles.cancelChip, pressed && styles.pressed]}
        >
          <Text style={styles.cancelChipLabel}>Cancel</Text>
        </Pressable>
      </View>

      {(trimmedPrompt || photoUri) && (
        <View style={styles.promptQuote}>
          <View style={styles.promptQuoteBar} />
          {photoUri && (
            <Image source={{ uri: photoUri }} accessibilityLabel="Attached meal photo" style={styles.loadingThumb} />
          )}
          <Text numberOfLines={2} style={styles.promptQuoteText}>
            {trimmedPrompt || 'Meal photo'}
          </Text>
        </View>
      )}

      <View style={styles.phaseStrip} accessible={false}>
        {CAPTURE_STAGE_ORDER.map((step, index) => {
          const done = index < stageIndex;
          const active = index === stageIndex;
          return (
            <View key={step} style={styles.phaseTrack}>
              {done ? (
                <View style={styles.phaseFillDone} />
              ) : active ? (
                <Animated.View style={[styles.phaseFillActive, activeBarStyle]} />
              ) : null}
            </View>
          );
        })}
      </View>

      <View style={styles.skelList} accessible={false}>
        {[
          { width: '64%' as const, subWidth: '38%' as const, anim: skelAStyle },
          { width: '52%' as const, subWidth: '44%' as const, anim: skelBStyle },
          { width: '58%' as const, subWidth: '34%' as const, anim: skelCStyle },
        ].map((row, idx) => (
          <Animated.View key={idx} style={[styles.skelRow, idx > 0 && styles.skelRowDivided, row.anim]}>
            <View style={styles.skelGlyph} />
            <View style={styles.skelCopy}>
              <View style={[styles.skelBar, { width: row.width }]} />
              <View style={[styles.skelSubBar, { width: row.subWidth }]} />
            </View>
            <View style={styles.skelKcal} />
          </Animated.View>
        ))}
      </View>
    </Animated.View>
  );
}

export interface DraftAskOption { id: string; label: string; selected?: boolean | undefined }
export interface DraftAskChipsProps {
  questionId: string;
  label: string;
  options: DraftAskOption[];
  disabled?: boolean;
  onSelect: (questionId: string, optionId: string) => void;
}
export function DraftAskChips({ questionId, label, options, disabled = false, onSelect }: DraftAskChipsProps) {
  return (
    <View style={styles.askBlock} accessibilityRole="radiogroup" accessibilityLabel={label}>
      <Text style={styles.askLabel}>{label}</Text>
      <View style={styles.askOptions}>
        {options.map(option => {
          const selected = !!option.selected;
          return (
            <Pressable
              key={option.id}
              hitSlop={{ top: 4, bottom: 4 }}
              accessibilityRole="radio"
              accessibilityLabel={option.label}
              accessibilityState={{ checked: selected, selected, disabled }}
              disabled={disabled}
              onPress={() => { hapticSelection(); onSelect(questionId, option.id); }}
              style={({ pressed }) => [
                styles.chip,
                selected && styles.chipSelected,
                disabled && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={[styles.chipLabel, selected && styles.chipLabelSelected]}>{option.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export interface MealDraftPanelProps {
  mealLabel: string;
  title: string;
  nutrients: NutrientProfile | null;
  energyUnit: 'kcal' | 'kJ';
  isEstimated: boolean;
  loggedEnergyText?: string | undefined;
  photoUri?: string | null | undefined;
  itemCount: number;
  questions?: ReactNode;
  error?: string | null;
  onConfirmAll: () => void;
  onDismissAll: () => void;
  blocked: boolean;
  confirming: boolean;
  savingMeal: boolean;
  onSaveAsMeal: (name: string) => Promise<boolean> | void;
  children: ReactNode;
}

export function MealDraftPanel({
  mealLabel,
  title,
  nutrients,
  energyUnit,
  isEstimated,
  loggedEnergyText,
  photoUri,
  itemCount,
  questions,
  error,
  onConfirmAll,
  onDismissAll,
  blocked,
  confirming,
  savingMeal,
  onSaveAsMeal,
  children,
}: MealDraftPanelProps) {
  const [reviewing, setReviewing] = useState(false);
  const [naming, setNaming] = useState(false);
  const [mealName, setMealName] = useState<string | null>(null);
  const saveName = (mealName ?? title).trim();
  const busy = blocked || savingMeal || confirming;
  const canSaveMeal = !busy && saveName.length > 0;
  const energy = number(energyValue(nutrients?.kcal, energyUnit));

  const save = () => {
    if (!canSaveMeal) return;
    void Promise.resolve(onSaveAsMeal(saveName)).then(saved => {
      if (saved === false) return;
      hapticSuccess();
      setNaming(false);
      setMealName(null);
    });
  };

  return (
    <View style={styles.panelRoot}>
      <View style={styles.panelHead}>
        <View style={styles.node}>
          <DoopIcon name={mealDaypartGlyph(mealLabel)} size={24} color={colors.accent} />
        </View>
        <Text accessibilityRole="header" style={styles.mealLabel}>{mealLabel}</Text>
        {loggedEnergyText && <Text style={styles.headLogged}>{loggedEnergyText} logged</Text>}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss AI draft"
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={() => { hapticWarning(); onDismissAll(); }}
          style={({ pressed }) => [styles.iconBtn, pressed && styles.pressed]}
        >
          <DoopIcon name="close" size={16} color={colors.muted} />
        </Pressable>
      </View>

      <View style={[ui.card, styles.sheet]}>
        <View style={styles.titleRow}>
          <View style={styles.headCopy}>
            <View style={styles.headSub}>
              <DoopIcon name="sparkle" size={12} color={colors.accent} />
              <Text style={styles.headTag}>AI draft meal</Text>
            </View>
            <Text accessibilityRole="header" style={ui.title}>{title}</Text>
          </View>
          {photoUri && <Image source={{ uri: photoUri }} accessibilityLabel="Meal photo" style={styles.photo} />}
        </View>

        <RecipeHero nutrients={nutrients} energyUnit={energyUnit} compact estimated={isEstimated} />
        {questions}

        <View>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: reviewing }}
            onPress={() => { hapticSelection(); setReviewing(value => !value); }}
            style={({ pressed }) => [styles.reviewRow, pressed && styles.pressed]}
          >
            <Text style={styles.reviewLabel}>
              {reviewing ? 'Hide ingredients' : `Review ${itemCount} ${itemCount === 1 ? 'ingredient' : 'ingredients'}`}
            </Text>
            <View style={reviewing && styles.expandedChevron}>
              <DoopIcon name="chevronDown" size={16} color={colors.muted} />
            </View>
          </Pressable>
          <RevealPanel visible={reviewing} direction="down">
            <View
              accessibilityElementsHidden={!reviewing}
              importantForAccessibility={reviewing ? 'auto' : 'no-hide-descendants'}
            >
              {children}
            </View>
          </RevealPanel>
        </View>

        <ErrorMessage message={error ?? null} />
        <View>
          <Button
            primary
            label={confirming ? 'Adding…' : `Add to ${mealLabel} · ${isEstimated ? '~' : ''}${energy} ${energyUnit}`}
            accessibilityLabel={confirming ? 'Adding meal' : `Add to ${mealLabel}, ${isEstimated ? 'about ' : ''}${energy} ${energyUnit}`}
            disabled={busy}
            onPress={() => { hapticSuccess(); onConfirmAll(); }}
          />
          <View style={styles.saveAction}>
            <Button
              quiet
              label={naming ? 'Cancel saving' : 'Save as meal'}
              disabled={busy}
              onPress={() => { hapticSelection(); setNaming(value => !value); }}
            />
          </View>
          <RevealPanel visible={naming} direction="down">
            <View style={styles.saveRow} accessibilityElementsHidden={!naming} importantForAccessibility={naming ? 'auto' : 'no-hide-descendants'}>
              <TextInput
                accessibilityLabel="Saved meal name"
                value={mealName ?? title}
                onChangeText={setMealName}
                editable={!busy}
                placeholder="Meal name"
                placeholderTextColor={colors.muted}
                returnKeyType="done"
                onSubmitEditing={save}
                style={[ui.input, styles.saveInput]}
              />
              <Button label={savingMeal ? 'Saving…' : 'Save'} disabled={!canSaveMeal} onPress={save} />
            </View>
          </RevealPanel>
        </View>
      </View>
    </View>
  );
}

export interface AIFailedCardProps {
  mealLabel?: string | undefined;
  reasonText: string;
  onRetry?: (() => void) | undefined;
  onSearchInstead: () => void;
  onDismiss?: (() => void) | undefined;
}
export function AIFailedCard({ mealLabel, reasonText, onRetry, onSearchInstead, onDismiss }: AIFailedCardProps) {
  return (
    <View style={styles.failed}>
      <View style={styles.failedHead}>
        <DoopIcon name="sparkle" size={16} color={colors.accent} />
        <Text style={styles.failedLabel}>{mealLabel ? `${mealLabel} · ` : ''}Couldn’t estimate</Text>
        {onDismiss && (
          <Pressable accessibilityRole="button" accessibilityLabel="Dismiss AI notice" onPress={onDismiss} style={styles.iconBtn}>
            <DoopIcon name="close" size={14} color={colors.muted} />
          </Pressable>
        )}
      </View>
      <Text style={styles.reason}>{reasonText}</Text>
      <View style={ui.wrap}>
        {onRetry && <Button label="Retry" quiet onPress={onRetry} />}
        <Button label="Search instead" quiet onPress={onSearchInstead} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  sparkleRow: { minHeight: 46, flexDirection: 'row', alignItems: 'center', gap: 9, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 14, borderWidth: 1, borderColor: 'rgba(122,162,247,0.42)', backgroundColor: 'rgba(122,162,247,0.11)' },
  sparkleSummary: { ...fontFace('semibold'), flex: 1, color: colors.ink, fontSize: 13 },
  sparklePill: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, backgroundColor: colors.accent },
  sparklePillText: { ...fontFace('bold'), color: colors.onAccent, fontSize: 11 },

  loadingCard: { backgroundColor: colors.surface, borderWidth: 1, borderStyle: 'dashed', borderColor: 'rgba(122,162,247,0.42)', borderRadius: radius.r16, padding: 14, gap: 12, marginTop: 4, marginBottom: 14 },
  loadingHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  loadingOrb: { width: 30, height: 30, borderRadius: 15, backgroundColor: 'rgba(122,162,247,0.12)', borderWidth: 1, borderStyle: 'dashed', borderColor: 'rgba(122,162,247,0.45)', alignItems: 'center', justifyContent: 'center' },
  loadingHeadCopy: { flex: 1, gap: 1 },
  loadingTitle: { ...fontFace('bold'), fontSize: 14, color: colors.ink },
  loadingStage: { ...fontFace('medium'), fontSize: 12, color: colors.accent },
  cancelChip: { height: 30, paddingHorizontal: 11, borderRadius: radius.full, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  cancelChipLabel: { ...fontFace('semibold'), fontSize: 12, color: colors.muted },
  promptQuote: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: 'rgba(26,27,38,0.55)', borderWidth: 1, borderColor: colors.hairline, borderRadius: radius.r12, paddingHorizontal: 11, paddingVertical: 9 },
  promptQuoteBar: { width: 2, alignSelf: 'stretch', borderRadius: 1, backgroundColor: 'rgba(122,162,247,0.6)' },
  loadingThumb: { width: 34, height: 34, borderRadius: 8, borderWidth: 1, borderColor: colors.border },
  promptQuoteText: { ...fontFace('medium'), flex: 1, fontSize: 13, lineHeight: 18, color: colors.ink, opacity: 0.9 },
  phaseStrip: { flexDirection: 'row', gap: 6 },
  phaseTrack: { flex: 1, height: 3, borderRadius: 999, backgroundColor: colors.track, overflow: 'hidden' },
  phaseFillDone: { flex: 1, backgroundColor: colors.accent, borderRadius: 999 },
  phaseFillActive: { flex: 1, backgroundColor: colors.accent, borderRadius: 999 },
  skelList: { marginTop: 2 },
  skelRow: { height: 54, flexDirection: 'row', alignItems: 'center', gap: 10 },
  skelRowDivided: { borderTopWidth: 1, borderTopColor: colors.hairline },
  skelGlyph: { width: 32, height: 32, borderRadius: 16, borderWidth: 1, borderStyle: 'dashed', borderColor: colors.hairline, backgroundColor: 'rgba(169,177,214,0.06)' },
  skelCopy: { flex: 1, gap: 7 },
  skelBar: { height: 10, borderRadius: 5, backgroundColor: 'rgba(169,177,214,0.14)' },
  skelSubBar: { height: 8, borderRadius: 4, backgroundColor: 'rgba(169,177,214,0.09)' },
  skelKcal: { height: 12, width: 36, borderRadius: 5, backgroundColor: 'rgba(169,177,214,0.14)' },

  panelRoot: { marginBottom: 10 },
  panelHead: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10 },
  node: { width: 40, height: 40, borderRadius: radius.r20, borderWidth: 1.5, borderStyle: 'dashed', borderColor: 'rgba(122,162,247,0.52)', backgroundColor: 'rgba(122,162,247,0.08)', justifyContent: 'center', alignItems: 'center' },
  mealLabel: { ...fontFace('semibold'), fontSize: 16, color: colors.ink, flex: 1 },
  headLogged: { ...fontFace('medium'), ...tabularNums, fontSize: 12, color: colors.muted },
  iconBtn: { width: 44, height: 44, borderRadius: 10, justifyContent: 'center', alignItems: 'center' },
  sheet: { marginTop: 2 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  headCopy: { flex: 1, minWidth: 0, gap: 3 },
  headSub: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  headTag: { ...fontFace('semibold'), fontSize: 12, color: colors.accent },
  photo: { width: 44, height: 44, borderRadius: 9, borderWidth: 1, borderColor: colors.border },
  reviewRow: { minHeight: 44, borderTopWidth: 1, borderTopColor: colors.hairline, flexDirection: 'row', alignItems: 'center', gap: 8 },
  reviewLabel: { ...fontFace('semibold'), color: colors.ink, fontSize: 14, flex: 1 },
  expandedChevron: { transform: [{ rotate: '180deg' }] },

  askBlock: { gap: 5 },
  askLabel: { ...fontFace('medium'), color: colors.muted, fontSize: 11.5, opacity: 0.76 },
  askOptions: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: {
    minHeight: 32,
    paddingHorizontal: 11,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: 'transparent',
    justifyContent: 'center',
    alignItems: 'center',
  },
  chipSelected: {
    backgroundColor: 'rgba(122,162,247,0.14)',
    borderColor: colors.accent,
  },
  chipLabel: { ...fontFace('semibold'), fontSize: 12, color: colors.muted },
  chipLabelSelected: { color: colors.accent },

  saveAction: { alignItems: 'center' },
  saveRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  saveInput: { flex: 1, minWidth: 0 },

  failed: { gap: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, borderRadius: 16, padding: 14, marginVertical: 8 },
  failedHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  failedLabel: { ...fontFace('semibold'), color: colors.ink, fontSize: 13, flex: 1 },
  reason: { ...fontFace('medium'), color: colors.muted, fontSize: 12 },
  disabled: { opacity: 0.45 },
  pressed: { opacity: 0.72 },
});
