import { Children, useState, type ReactNode } from 'react';
import { Image, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import type { NutrientProfile } from '../../../domain';
import { hapticLight, hapticSelection, hapticSuccess, hapticWarning } from '../../haptics';
import { colors, fontFace, radius, tabularNums } from '../../tokens';
import { DoopIcon, mealDaypartGlyph } from '../DoopIcons';
import { RevealPanel } from '../doop/Motion';
import { MealDestinationPills } from '../doop/PortionAndMacro';
import { Button, energyValue, ErrorMessage, number, ui } from '../primitives';
import { DraftButtonFill, DraftReveal, DraftTotal, SpringPressable } from './DraftMotion';
import { ingredientDelay } from './draftLayoutMath';
import { RecipeHero } from '../recipes/MealParts';
export { AICaptureLoadingCard, type AICaptureLoadingCardProps } from './DraftActivity';

export interface SparklePromptRowProps {
  summary: string;
  actionLabel?: string | undefined;
  onPress: () => void;
  busy?: boolean | undefined;
  disabled?: boolean | undefined;
}
export function SparklePromptRow({ summary, actionLabel = 'Draft with AI', onPress, busy, disabled }: SparklePromptRowProps) {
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
  embedded?: boolean | undefined;
  revision: number;
  previousKcal: number | null;
  onEdit?: (() => void) | undefined;
  mealLabel: string;
  switchedFromMeal?: string | undefined;
  availableMeals?: string[] | undefined;
  onChangeMeal?: ((meal: string) => void) | undefined;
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
  embedded, onEdit, revision, previousKcal,
  mealLabel,
  switchedFromMeal,
  availableMeals,
  onChangeMeal,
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
  const [choosingMeal, setChoosingMeal] = useState(false);
  const [mealName, setMealName] = useState<string | null>(null);
  const saveName = (mealName ?? title).trim();
  const busy = blocked || savingMeal || confirming;
  const canSwitchMeal = Boolean(onChangeMeal && availableMeals && availableMeals.length > 1);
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
      {!embedded && <View style={styles.panelHead}>
        <Pressable
          accessibilityRole={canSwitchMeal ? 'button' : undefined}
          accessibilityLabel={canSwitchMeal ? `${mealLabel}. Tap to switch meal.` : undefined}
          accessibilityState={canSwitchMeal ? { expanded: choosingMeal, disabled: busy } : undefined}
          disabled={!canSwitchMeal || busy}
          onPress={() => { hapticSelection(); setChoosingMeal(open => !open); }}
          style={({ pressed }) => [styles.headMealTrigger, canSwitchMeal && pressed && styles.pressed]}
        >
          <View style={styles.node}>
            <DoopIcon name={mealDaypartGlyph(mealLabel)} size={24} color={colors.accent} />
          </View>
          <Text accessibilityRole="header" numberOfLines={1} style={styles.mealLabel}>{mealLabel}</Text>
          {canSwitchMeal ? (
            <View style={choosingMeal ? styles.expandedChevron : undefined}>
              <DoopIcon name="chevronDown" size={14} color={colors.muted} />
            </View>
          ) : null}
        </Pressable>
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
      </View>}

      {!embedded && canSwitchMeal && availableMeals && onChangeMeal ? (
        <RevealPanel visible={choosingMeal} direction="down" style={styles.mealPickerWrap}>
          <MealDestinationPills
            meals={availableMeals}
            selectedMeals={[mealLabel]}
            mode="select"
            variant="calm"
            disabled={busy}
            onPress={nextMeal => {
              setChoosingMeal(false);
              if (nextMeal !== mealLabel) onChangeMeal(nextMeal);
            }}
          />
        </RevealPanel>
      ) : null}

      <View style={[ui.card, styles.sheet, embedded && styles.liveSheet]}>
        <View style={styles.titleRow}>
          <View style={styles.headCopy}>
            {(embedded || switchedFromMeal) && (
              <View style={styles.headSub}>
                {embedded && (
                  <Pressable
                    accessibilityRole={canSwitchMeal ? 'button' : undefined}
                    accessibilityLabel={canSwitchMeal ? `Draft ${revision}, ${mealLabel}. Tap to change meal.` : undefined}
                    accessibilityState={canSwitchMeal ? { expanded: choosingMeal, disabled: busy } : undefined}
                    disabled={!canSwitchMeal || busy}
                    onPress={() => { hapticSelection(); setChoosingMeal(open => !open); }}
                    style={({ pressed }) => [styles.kickerTrigger, canSwitchMeal && pressed && styles.pressed]}
                  >
                    <Text style={styles.kicker}>Draft {revision} · {mealLabel}</Text>
                    {canSwitchMeal ? (
                      <View style={choosingMeal ? styles.expandedChevron : undefined}>
                        <DoopIcon name="chevronDown" size={12} color={colors.accent} />
                      </View>
                    ) : null}
                  </Pressable>
                )}
                {switchedFromMeal ? (
                  <Pressable
                    accessibilityRole={canSwitchMeal ? 'button' : undefined}
                    accessibilityLabel={canSwitchMeal ? `Moved from ${switchedFromMeal}. Tap to change meal.` : `Moved from ${switchedFromMeal}`}
                    disabled={!canSwitchMeal || busy}
                    onPress={() => { hapticSelection(); setChoosingMeal(open => !open); }}
                    style={({ pressed }) => [styles.movedPill, canSwitchMeal && pressed && styles.pressed]}
                  >
                    <Text numberOfLines={1} style={styles.movedPillText}>{`Moved from ${switchedFromMeal}`}</Text>
                  </Pressable>
                ) : null}
              </View>
            )}
            <Text accessibilityRole="header" style={embedded ? styles.draftTitle : ui.title}>{title}</Text>
          </View>
          {embedded && <DraftTotal value={energyValue(nutrients?.kcal, energyUnit)} from={energyValue(previousKcal, energyUnit)}
            estimated={isEstimated} unit={energyUnit} />}
          {photoUri && <Image source={{ uri: photoUri }} accessibilityLabel="Meal photo" style={styles.photo} />}
        </View>

        {embedded && canSwitchMeal && availableMeals && onChangeMeal ? (
          <RevealPanel visible={choosingMeal} direction="down" style={styles.embeddedMealPickerWrap}>
            <MealDestinationPills
              meals={availableMeals}
              selectedMeals={[mealLabel]}
              mode="select"
              variant="calm"
              disabled={busy}
              onPress={nextMeal => {
                setChoosingMeal(false);
                if (nextMeal !== mealLabel) onChangeMeal(nextMeal);
              }}
            />
          </RevealPanel>
        ) : null}

        <DraftReveal enabled={!!embedded} delay={170}>
          <RecipeHero macrosOnly={!!embedded} nutrients={nutrients} energyUnit={energyUnit} compact estimated={isEstimated} />
        </DraftReveal>
        {questions && <DraftReveal enabled={!!embedded} delay={230}>{questions}</DraftReveal>}

        {embedded ? Children.map(children, (child, index) => (
          <DraftReveal delay={ingredientDelay(index)}>{child}</DraftReveal>
        )) : <View>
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
        </View>}

        <ErrorMessage message={error ?? null} />
        <DraftReveal enabled={!!embedded} delay={ingredientDelay(itemCount) + 95}>
          <View>
            {embedded ? (
              <SpringPressable
                accessibilityRole="button"
                accessibilityLabel={`Add to ${mealLabel}, ${isEstimated ? 'about ' : ''}${energy} ${energyUnit}`}
                disabled={busy}
                onPress={onConfirmAll}
                style={[styles.log, busy && styles.disabled]}
              >
                <DraftButtonFill triggerKey={`${revision}:${energy}`} />
                <Text style={styles.logText}>{confirming ? 'Adding…' : `Add to ${mealLabel} · ${isEstimated ? '~' : ''}${energy} ${energyUnit}`}</Text>
              </SpringPressable>
            ) : (
              <Button primary label={confirming ? 'Adding…' : `Add to ${mealLabel}`}
                accessibilityLabel={confirming ? 'Adding meal' : `Add to ${mealLabel}, ${isEstimated ? 'about ' : ''}${energy} ${energyUnit}`}
                disabled={busy} onPress={onConfirmAll} />
            )}
            <View style={[styles.saveAction, { flexDirection: 'row', justifyContent: embedded ? 'space-between' : 'space-evenly' }]}>
              {embedded && <Button quiet label="Discard" accessibilityLabel="Discard draft" disabled={busy}
                onPress={() => { hapticWarning(); onDismissAll(); }} />}
              {onEdit && <Button quiet label="Revise" disabled={busy} onPress={onEdit} />}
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
        </DraftReveal>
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

  panelRoot: { marginBottom: 10 },
  panelHead: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10 },
  headMealTrigger: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 10 },
  mealPickerWrap: { marginBottom: 8 },
  node: { width: 40, height: 40, borderRadius: radius.r20, borderWidth: 1.5, borderStyle: 'dashed', borderColor: 'rgba(122,162,247,0.52)', backgroundColor: 'rgba(122,162,247,0.08)', justifyContent: 'center', alignItems: 'center' },
  mealLabel: { ...fontFace('semibold'), fontSize: 16, color: colors.ink, flexShrink: 1 },
  headLogged: { ...fontFace('medium'), ...tabularNums, fontSize: 12, color: colors.muted },
  iconBtn: { width: 44, height: 44, borderRadius: 10, justifyContent: 'center', alignItems: 'center' },
  sheet: { marginTop: 2 },
  liveSheet: {
    padding: 14,
    gap: 10,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  kicker: { ...fontFace('bold'), fontSize: 10, color: colors.accent, textTransform: 'uppercase', letterSpacing: 1 },
  draftTitle: { ...fontFace('bold'), color: colors.ink, fontSize: 16 },
  log: { minHeight: 45, borderRadius: radius.r12, overflow: 'hidden', alignItems: 'center', justifyContent: 'center', backgroundColor: colors.accent },
  logText: { ...fontFace('extrabold'), color: colors.onAccent, fontSize: 14, ...tabularNums },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  headCopy: { flex: 1, minWidth: 0, gap: 3 },
  headSub: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  kickerTrigger: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  embeddedMealPickerWrap: { marginTop: 2 },
  movedPill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.full, backgroundColor: 'rgba(122,162,247,0.14)', borderWidth: 1, borderColor: 'rgba(122,162,247,0.34)' },
  movedPillText: { ...fontFace('semibold'), fontSize: 11, color: colors.accent },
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
