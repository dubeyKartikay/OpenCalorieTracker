import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { AccessibilityInfo, ActivityIndicator, Keyboard, Pressable, StyleSheet, Text, TextInput, View, type LayoutChangeEvent } from 'react-native';
import Animated, { cancelAnimation, Easing, Extrapolation, interpolate, useAnimatedStyle, useReducedMotion, useSharedValue, withDelay, withSequence, withSpring, withTiming } from 'react-native-reanimated';
import Svg, { Circle } from 'react-native-svg';
import { router } from 'expo-router';
import { scheduleOnRN } from 'react-native-worklets';
import { useAction, useAppRuntime, useAsyncResource, useDebouncedValue, usePreferences } from '../../app/AppRuntimeContext';
import { availableUnits, defaultQuantity, localDate, MEALS, mealsForDay } from '../../app/controller';
import { calculateNutrition, generateId, resolveQuantityToBasis } from '../../domain';
import type { DiaryEntrySnapshot, FoodRecord, FoodUnit, NutrientProfile, Quantity } from '../../domain';
import type { CatalogSearchResult, SearchCandidate, SearchKind } from '../../catalog';
import { parseDecimalInput } from '../format';
import { foodRowLabel, foodSource } from '../foodLabels';
import { foodKey, GLOBAL_FOOD_UNITS_KEY } from '../../storage';
import { hapticLight, hapticMedium, hapticSelection, hapticSuccess } from '../haptics';
import { colors, fontFace, MIN_TOUCH_TARGET, radius, tabularNums } from '../tokens';
import { CUSTOM_FOOD_BASIS_OPTIONS, customFoodNutrientFields, parseCustomFoodNutrients, type CustomFoodBasis } from './capture/customFoodForm';
import { SegmentedSwitch } from './capture/BarcodeCards';
import {
  appendFallbackUnits,
  buildCustomFoodUnit,
  buildPortionCandidates,
  formatAddToMealsLabel,
  formatQuantityLabel,
  kindOfFood,
  mergeSelectedPortion,
  orderSelectedMeals,
  previewCustomUnitKcal,
  pricePortionCandidates,
  supportedBaseUnits,
  toggleMealSelection,
  type CustomBaseUnit,
} from './customUnitMath';
import { LearnedPortionChips, MacroProportionBar, MealDestinationPills, NumericEditor } from './doop';
import {
  clearPendingShowMore,
  commitShowMore,
  computeBucketDisclosureSlice,
  createPaginatedSearchState,
  failShowMore,
  makeSearchScopeKey,
  normalizeSearchDisclosureConfig,
  parsePinIdList,
  planShowMoreTransition,
  reconcilePortionChoiceScope,
  resolveDisclosureState,
  resolveRequestedPortionForFood,
  resolveRowInitialPortion,
  syncPaginatedSearchScope,
  type FailedPageRequest,
  type PaginatedSearchState,
  type SearchBucket,
  type SearchDisclosureConfig,
  type SearchDisclosureState,
  type SessionGuardedAddResult,
} from './foodSearchState';
import { SwipeToPinRow } from './gestures';
import { DoopIcon, inferFoodGlyph } from './DoopIcons';
import { energy, energyValue, ErrorMessage, number } from './primitives';

export const GLOBAL_UNITS = GLOBAL_FOOD_UNITS_KEY;
export const PIN_KEY = 'libraryVisualPins';
export const kindOf = kindOfFood;
export const labelOf = formatQuantityLabel;
export const withUnits = appendFallbackUnits;
export function usualQuantity(food: FoodRecord): Quantity {
  const fallback = defaultQuantity(food);
  if (kindOf(food) === 'meal') return fallback;
  const factor = resolveQuantityToBasis(food, fallback).factor;
  const named = food.units.find(unit => { try { return Math.abs(resolveQuantityToBasis(food, { amount: 1, unit: unit.label }).factor - factor) < 0.0001; } catch { return false; } });
  return named ? { amount: 1, unit: named.label } : fallback;
}
const UNIT_SCOPE_OPTIONS = [
  { value: 'food', label: 'This food' },
  { value: 'all', label: 'All foods' },
];

/** Compact inline custom-unit creator (`1 [name] = [amount] [base ▾]`) that stays inside the open card. */
export function InlineCustomUnitForm({
  food,
  showScope = false,
  onSaved,
  onCancel,
  onEnsureVisible,
}: {
  food: FoodRecord;
  showScope?: boolean;
  onSaved: (food: FoodRecord, unit: string) => void;
  onCancel: () => void;
  onEnsureVisible?: ((node: ComponentRef<typeof View> | null) => void) | undefined;
}) {
  const { controller } = useAppRuntime();
  const energyUnit = usePreferences().value?.energyUnit ?? 'kcal';
  const action = useAction();
  const baseUnits = useMemo(() => supportedBaseUnits(food), [food]);
  const [name, setName] = useState('');
  const [amount, setAmount] = useState('');
  const [scope, setScope] = useState<'food' | 'all'>('food');
  const [selectedBase, setSelectedBase] = useState<CustomBaseUnit>(() => baseUnits[0] ?? 'g');
  const [basePickerOpen, setBasePickerOpen] = useState(false);
  const formRef = useRef<ComponentRef<typeof View> | null>(null);
  const amountRef = useRef<ComponentRef<typeof TextInput> | null>(null);

  useEffect(() => {
    onEnsureVisible?.(formRef.current);
    return () => {
      onEnsureVisible?.(null);
    };
  }, [basePickerOpen, onEnsureVisible]);

  const baseUnit: CustomBaseUnit = baseUnits.includes(selectedBase) ? selectedBase : (baseUnits[0] ?? 'g');
  const numericAmount = parseDecimalInput(amount);
  const canSave = name.trim().length > 0 && Number.isFinite(numericAmount) && numericAmount > 0 && !action.busy;
  const previewKcal = useMemo(
    () => previewCustomUnitKcal(food, name, amount, baseUnit),
    [amount, baseUnit, food, name],
  );

  const submit = () => {
    void action.run(async () => {
      const { unit, updatedFood } = buildCustomFoodUnit(food, name, numericAmount, baseUnit);
      await controller.savePersonalUnit(food, unit);
      if (showScope && scope === 'all') {
        await controller.deps.library.upsertUserFoodUnit(GLOBAL_UNITS, unit);
        controller.refresh();
      }
      Keyboard.dismiss();
      hapticSuccess();
      onSaved(updatedFood, unit.label);
    });
  };

  return (
    <View ref={formRef} collapsable={false} style={styles.unitForm} accessibilityLabel="Add custom portion unit">
      <View style={styles.unitEqRow}>
        <Text style={styles.unitEqLabel}>1</Text>
        <TextInput
          autoFocus
          accessibilityLabel="Custom unit name"
          placeholder="bowl"
          placeholderTextColor={colors.muted}
          value={name}
          onChangeText={setName}
          onFocus={() => onEnsureVisible?.(formRef.current)}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="next"
          onSubmitEditing={() => amountRef.current?.focus()}
          style={[styles.unitEqInput, styles.unitNameInput]}
        />
        <Text style={styles.unitEqLabel}>=</Text>
        <TextInput
          ref={amountRef}
          accessibilityLabel="Custom unit amount"
          placeholder={baseUnit === 'serving' ? '1' : '250'}
          placeholderTextColor={colors.muted}
          value={amount}
          onChangeText={setAmount}
          onFocus={() => onEnsureVisible?.(formRef.current)}
          keyboardType="decimal-pad"
          returnKeyType="done"
          onSubmitEditing={() => { if (canSave) submit(); }}
          style={[styles.unitEqInput, styles.unitAmountInput]}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Base unit ${baseUnit}`}
          accessibilityState={baseUnits.length > 1 ? { expanded: basePickerOpen } : undefined}
          disabled={baseUnits.length <= 1}
          onPress={() => setBasePickerOpen(open => !open)}
          style={({ pressed }) => [
            styles.baseUnitTrigger,
            basePickerOpen && styles.baseUnitTriggerOpen,
            pressed && baseUnits.length > 1 && { opacity: 0.72 },
          ]}
        >
          <Text style={[styles.baseUnitText, basePickerOpen && styles.accent]}>{baseUnit}</Text>
          {baseUnits.length > 1 ? (
            <View style={basePickerOpen ? { transform: [{ rotate: '180deg' }] } : undefined}>
              <DoopIcon name="chevronDown" size={12} color={basePickerOpen ? colors.accent : colors.muted} />
            </View>
          ) : null}
        </Pressable>
      </View>

      {basePickerOpen && baseUnits.length > 1 ? (
        <View style={styles.baseUnitMenu} accessibilityLabel="Select base unit">
          {baseUnits.map(option => {
            const active = option === baseUnit;
            return (
              <Pressable
                key={option}
                accessibilityRole="button"
                accessibilityLabel={`Base unit ${option}`}
                accessibilityState={{ selected: active }}
                onPress={() => {
                  hapticSelection();
                  setSelectedBase(option);
                  setBasePickerOpen(false);
                }}
                style={({ pressed }) => [
                  styles.baseUnitOption,
                  active && styles.baseUnitOptionActive,
                  pressed && { opacity: 0.72 },
                ]}
              >
                <Text style={[styles.baseUnitOptionText, active && styles.onAccent]}>{option}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {showScope ? (
        <SegmentedSwitch
          options={UNIT_SCOPE_OPTIONS}
          value={scope}
          disabled={action.busy}
          onChange={value => setScope(value as 'food' | 'all')}
        />
      ) : null}

      <View style={styles.unitFooterRow}>
        <Text numberOfLines={1} style={previewKcal != null ? styles.unitPreviewText : styles.unitHintText}>
          {previewKcal != null
            ? `1 ${name.trim() || 'unit'} · ${energy(previewKcal, energyUnit)}`
            : `e.g. 1 bowl = ${baseUnit === 'serving' ? '0.5 serving' : `250 ${baseUnit}`}`}
        </Text>
        <View style={styles.unitActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel custom unit"
            disabled={action.busy}
            onPress={() => {
              Keyboard.dismiss();
              onCancel();
            }}
            style={({ pressed }) => [styles.unitCancelBtn, pressed && { opacity: 0.7 }]}
          >
            <Text style={styles.unitCancelText}>Cancel</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Save custom unit"
            accessibilityState={{ disabled: !canSave }}
            disabled={!canSave}
            onPress={submit}
            style={({ pressed }) => [
              styles.unitSaveBtn,
              !canSave && styles.unitSaveBtnDisabled,
              pressed && canSave && { opacity: 0.8 },
            ]}
          >
            <Text style={styles.unitSaveText}>{action.busy ? 'Saving…' : 'Save'}</Text>
          </Pressable>
        </View>
      </View>
      <ErrorMessage message={action.error} />
    </View>
  );
}

const HOLD_OPEN_DELAY_MS = 380;
const HOLD_VISUAL_GRACE_MS = 90;

/** Quiet dashed orbital ring + top dot echoing Today's hold-gesture language. */
function HoldOrbitMark({ size, strokeWidth = 1.15, opacity = 0.55 }: { size: number; strokeWidth?: number; opacity?: number }) {
  const half = size / 2;
  const r = half - strokeWidth - 0.8;
  const dotR = size >= 24 ? 1.5 : 1.1;
  return (
    <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} pointerEvents="none">
      <Circle
        cx={half}
        cy={half}
        r={r}
        fill="none"
        stroke={colors.border}
        strokeWidth={strokeWidth}
        strokeOpacity={opacity}
        strokeDasharray={size >= 24 ? '3 3.5' : '2 2.2'}
      />
      <Circle cx={half} cy={half - r} r={dotR} fill={colors.muted} fillOpacity={Math.min(1, opacity + 0.15)} />
    </Svg>
  );
}

export interface FoodAddSubmission {
  food: FoodRecord;
  quantity: Quantity;
  meals: string[];
  date?: string;
}

interface PortionEditorProps {
  food: FoodRecord; meal: string; date?: string; quantity?: Quantity; onQuantityChange?: (quantity: Quantity) => void;
  onFoodChange?: (food: FoodRecord) => void;
  onPreviewChange?: (live: { quantity: Quantity; nutrients: NutrientProfile | undefined } | null) => void;
  entries?: DiaryEntrySnapshot[]; entriesReady?: boolean; disabled?: boolean;
  energyUnit?: 'kcal' | 'kJ' | undefined;
  mealSections?: string[] | undefined;
  onClose?: () => void;
  onAdded?: (meals: string[]) => void;
  onSubmitAdd?: ((input: FoodAddSubmission) => Promise<SessionGuardedAddResult>) | undefined;
  onDetailHoldStart?: () => void; onDetailHoldEnd?: () => void; onDetailHoldOpen?: () => void;
  onEnsureVisible?: ((node: ComponentRef<typeof View> | null) => void) | undefined;
}
export function PortionEditor({ food: original, meal, date, quantity, onQuantityChange, onFoodChange, onPreviewChange, entries = [], disabled = false, energyUnit: providedEnergyUnit, mealSections: providedMealSections, onAdded, onSubmitAdd, onDetailHoldStart, onDetailHoldEnd, onDetailHoldOpen, onEnsureVisible }: PortionEditorProps) {
  const { controller } = useAppRuntime();
  const hasProvidedPrefs = providedEnergyUnit !== undefined && providedMealSections !== undefined;
  const revision = controller.getRevision();
  const ownPreferences = useAsyncResource(
    useCallback(async () => {
      void revision;
      return hasProvidedPrefs ? null : controller.getPreferences();
    }, [controller, hasProvidedPrefs, revision]),
    hasProvidedPrefs ? 'provided-prefs' : 'portion-prefs',
  );
  const energyUnit = providedEnergyUnit ?? ownPreferences.value?.energyUnit ?? 'kcal';
  const meals = mealsForDay(providedMealSections ?? ownPreferences.value?.mealSections ?? [...MEALS], entries, [meal]);
  const originalKey = foodKey(original);
  const [ownQuantity, setOwnQuantity] = useState(() => usualQuantity(original));
  const [customFoodOverride, setCustomFoodOverride] = useState<{ base: FoodRecord; food: FoodRecord } | null>(null);
  const food = customFoodOverride?.base === original ? customFoodOverride.food : original;
  const [mealSelection, setMealSelection] = useState<{ defaultMeal: string; foodId: string; meals: string[] }>(() => ({
    defaultMeal: meal,
    foodId: originalKey,
    meals: [meal],
  }));
  const rawSelectedMeals = useMemo(
    () => (
      mealSelection.defaultMeal === meal && mealSelection.foodId === originalKey
        ? mealSelection.meals
        : [meal]
    ),
    [meal, mealSelection, originalKey],
  );
  const orderedSelectedMeals = useMemo(
    () => orderSelectedMeals(rawSelectedMeals, meals),
    [meals, rawSelectedMeals],
  );
  const validUnits = useMemo(() => availableUnits(food), [food]);
  const rawSelected = quantity ?? ownQuantity;
  const selected = useMemo(
    () => (validUnits.includes(rawSelected.unit) ? rawSelected : usualQuantity(food)),
    [food, rawSelected, validUnits],
  );
  const [typedState, setTypedState] = useState<{ unit: string; value: string } | null>(null);
  const typed = typedState && validUnits.includes(typedState.unit) ? typedState.value : null;
  const hasTyped = typed != null && typed.trim() !== '';
  const current = useMemo(
    () => (hasTyped ? { amount: Number(typed), unit: selected.unit } : selected),
    [hasTyped, selected, typed],
  );
  const [addingUnit, setAddingUnit] = useState(false);
  const canAddCustomUnit = useMemo(() => supportedBaseUnits(food).length > 0, [food]);
  const action = useAction();
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  const valid = Number.isFinite(current.amount) && current.amount > 0;
  const change = (next: Quantity) => { setOwnQuantity(next); onQuantityChange?.(next); };
  const data = useAsyncResource(useCallback(async () => {
    void revision;
    const learned = await controller.getLearnedPortions(food);
    const unique = buildPortionCandidates(food, usualQuantity(food), validUnits, learned);
    const portions = await Promise.all(
      unique.map(async portion => {
        const result = await controller.preview(food, portion).catch(() => null);
        return { ...portion, kcal: result?.nutrients?.kcal };
      }),
    );
    const parts = kindOf(food) === 'meal' ? (await controller.getMealTemplate(food.id.slice(5)))?.ingredients : undefined;
    return { portions, parts };
  }, [controller, food, revision, validUnits]), foodKey(food));
  const fallbackPortions = useMemo(() => {
    const unique = buildPortionCandidates(food, usualQuantity(food), validUnits);
    return pricePortionCandidates(food, unique);
  }, [food, validUnits]);
  const preview = useAsyncResource(
    useCallback(async () => (valid ? controller.preview(food, current) : null), [controller, food, current, valid]),
    `${foodKey(food)}:${current.amount}:${current.unit}`,
  );
  const nutrients = useMemo(() => {
    if (preview.value?.nutrients) return preview.value.nutrients;
    if (!valid) return undefined;
    try { return calculateNutrition(food, current); } catch { return undefined; }
  }, [current, food, preview.value, valid]);

  useEffect(() => {
    onPreviewChange?.(valid ? { quantity: current, nutrients } : null);
  }, [current, nutrients, onPreviewChange, valid]);
  useEffect(() => () => { onPreviewChange?.(null); }, [onPreviewChange]);

  const selectPortion = (next: Quantity) => {
    setAddingUnit(false);
    setTypedState(null);
    change(next);
  };
  const selectUnit = (unit: string) => {
    setAddingUnit(false);
    if (typed != null) setTypedState({ unit, value: typed });
    const nextAmount = hasTyped ? (Number(typed) || 1) : (unit === 'g' || unit === 'ml' ? 100 : 1);
    change({ amount: nextAmount, unit });
  };
  const toggleSelectedMeal = (destination: string) => {
    setMealSelection({
      defaultMeal: meal,
      foodId: originalKey,
      meals: toggleMealSelection(rawSelectedMeals, destination),
    });
  };
  const submitAdd = () => void action.run(async () => {
    if (disabled) return;
    if (!valid) throw new Error('Enter an amount greater than zero.');
    if (orderedSelectedMeals.length === 0) throw new Error('Select at least one meal.');
    const payload: FoodAddSubmission = {
      food,
      quantity: current,
      meals: orderedSelectedMeals,
      ...(date ? { date } : {}),
    };
    if (onSubmitAdd) {
      const result = await onSubmitAdd(payload);
      if (result.error) throw new Error(result.error);
      if (!result.committed || !mountedRef.current) return;
      change(current);
      setTypedState(null);
      setAddingUnit(false);
      return;
    }
    await controller.confirmToMeals(payload);
    hapticSuccess();
    if (!mountedRef.current) return;
    change(current);
    setTypedState(null);
    setAddingUnit(false);
    onAdded?.(orderedSelectedMeals);
  });
  const basePortions = useMemo(() => {
    const validSet = new Set(validUnits);
    const filtered = (data.value?.portions ?? fallbackPortions).filter(portion => validSet.has(portion.unit));
    return filtered.length > 0 ? filtered : fallbackPortions;
  }, [data.value?.portions, fallbackPortions, validUnits]);
  const displayedPortions = useMemo(
    () => mergeSelectedPortion(basePortions, food, selected),
    [basePortions, food, selected],
  );
  const partNames = data.value?.parts?.map(part => part.food.name).join(' · ') ?? '';
  const energyText = nutrients ? energy(nutrients.kcal, energyUnit) : null;
  const addButtonLabel = formatAddToMealsLabel(orderedSelectedMeals, energyText);
  const editorLocked = disabled || action.busy;
  const addDisabled = editorLocked || !valid || orderedSelectedMeals.length === 0 || preview.loading || addingUnit || !nutrients;

  return <View style={styles.expanded}>
    <LearnedPortionChips
      variant="calm"
      disabled={editorLocked}
      portions={displayedPortions.map(portion => ({
        label: labelOf(portion),
        energyLabel: energy(portion.kcal, energyUnit),
        selected: !hasTyped && current.amount === portion.amount && current.unit === portion.unit,
      }))}
      onSelect={index => {
        const portion = displayedPortions[index];
        if (portion) selectPortion({ amount: portion.amount, unit: portion.unit });
      }}
      moreExpanded={typed != null}
      onMore={() => {
        setAddingUnit(false);
        setTypedState(old => (old && validUnits.includes(old.unit) ? null : { unit: selected.unit, value: '' }));
      }}
    />
    {typed != null && (
      <NumericEditor
        disabled={editorLocked}
        value={typed}
        placeholder={number(selected.amount, 2)}
        onChange={value => setTypedState({ unit: selected.unit, value })}
        units={validUnits}
        selectedUnit={selected.unit}
        onSelectUnit={selectUnit}
        onAddUnit={canAddCustomUnit ? () => setAddingUnit(open => !open) : undefined}
        addUnitActive={addingUnit}
        unitEditor={
          <InlineCustomUnitForm
            food={food}
            onEnsureVisible={onEnsureVisible}
            onCancel={() => setAddingUnit(false)}
            onSaved={(updated, unit) => {
              setCustomFoodOverride({ base: original, food: updated });
              onFoodChange?.(updated);
              setAddingUnit(false);
              setTypedState(null);
              change({ amount: 1, unit });
            }}
          />
        }
        maxDecimals={2}
        allowEmpty
        confirmDisabled={editorLocked || !hasTyped || !valid}
        confirmLabel="Apply custom portion"
        cancelLabel="Close custom portion"
        onConfirm={() => {
          if (editorLocked || !valid) return;
          selectPortion(current);
        }}
        onCancel={() => {
          if (editorLocked) return;
          setAddingUnit(false);
          setTypedState(null);
        }}
        style={{ marginTop: 10 }}
      />
    )}
    <Pressable
      disabled={editorLocked}
      delayLongPress={HOLD_OPEN_DELAY_MS}
      onPressIn={editorLocked ? undefined : onDetailHoldStart}
      onPressOut={onDetailHoldEnd}
      onLongPress={editorLocked ? undefined : onDetailHoldOpen}
    >
      <MacroProportionBar proteinG={nutrients?.protein_g ?? 0} carbsG={nutrients?.carbs_g ?? 0} fatG={nutrients?.fat_g ?? 0} height={4} gap={2} style={styles.macroBar} />
      <View style={styles.macroWordsRow}>
        <View style={styles.macroWords}>
          {([
            ['protein', 'protein_g', colors.lavender],
            ['carbs', 'carbs_g', colors.mint],
            ['fat', 'fat_g', colors.peach],
          ] as const).map(([label, key, color]) => (
            <View key={key} style={styles.macroWord}>
              <View style={[styles.macroDot, { backgroundColor: color }]} />
              <Text style={styles.macroWordText}>{`${number(nutrients?.[key], 0)} g ${label}`}</Text>
            </View>
          ))}
        </View>
      </View>
    </Pressable>
    <View style={styles.mealGap}>
      <MealDestinationPills
        variant="calm"
        meals={meals}
        selectedMeals={orderedSelectedMeals}
        mode="select"
        disabled={disabled || action.busy || addingUnit}
        onPress={toggleSelectedMeal}
      />
    </View>
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={addButtonLabel}
      accessibilityState={{ disabled: addDisabled }}
      disabled={addDisabled}
      onPress={submitAdd}
      style={({ pressed }) => [
        styles.addCta,
        addDisabled && styles.addCtaDisabled,
        pressed && !addDisabled && { opacity: 0.84 },
      ]}
    >
      <Text numberOfLines={1} style={[styles.addCtaText, addDisabled && styles.addCtaTextDisabled]}>
        {action.busy ? 'Adding…' : addButtonLabel}
      </Text>
    </Pressable>
    {partNames ? (
      <View style={styles.footerRow}>
        <Pressable
          disabled={editorLocked}
          accessibilityRole="link"
          accessibilityLabel={`Edit meal ${food.name}`}
          accessibilityState={{ disabled: editorLocked }}
          onPress={() => router.push({ pathname: '/meals/[id]', params: { id: food.id.slice(5), meal, ...(date ? { date } : {}) } })}
          style={({ pressed }) => [styles.partsLink, editorLocked && { opacity: 0.45 }, pressed && !editorLocked && { opacity: 0.7 }]}
        >
          <Text numberOfLines={1} style={styles.partsText}>{partNames}</Text>
          <DoopIcon name="chevronRight" size={16} color={colors.muted} />
        </Pressable>
      </View>
    ) : null}
    <ErrorMessage message={data.error ?? preview.error ?? action.error} />
  </View>;
}

export interface LibrarySharedContext {
  ready: boolean;
  pinReady: boolean;
  globalUnits: FoodUnit[];
  entriesByFoodKey: Map<string, DiaryEntrySnapshot[]>;
  pinIds: Set<string>;
  savedMealPins: Set<string>;
  learnedByFoodKey: Map<string, Quantity[]>;
  energyUnit: 'kcal' | 'kJ';
  meals: string[];
}

const DEFAULT_MEALS: string[] = [...MEALS];
const EMPTY_UNITS: FoodUnit[] = [];
const EMPTY_ENTRIES_MAP = new Map<string, DiaryEntrySnapshot[]>();
const EMPTY_STRING_SET = new Set<string>();
const EMPTY_LEARNED_MAP = new Map<string, Quantity[]>();

const EXPAND_OPEN_MS = 220;
const EXPAND_CLOSE_MS = 170;

/**
 * Loads shared metadata (global custom units, learned portions, pins, and day entries)
 * once per list instead of per row. Reused by Library and the meal search composer.
 */
export function useLibrarySharedContext(
  targetDate: string,
  options?: {
    entries?: readonly DiaryEntrySnapshot[] | undefined;
    enabled?: boolean | undefined;
    energyUnit?: 'kcal' | 'kJ' | undefined;
    meals?: string[] | undefined;
    includePins?: boolean | undefined;
  },
) {
  const { controller } = useAppRuntime();
  const revision = controller.getRevision();
  const providedEnergyUnit = options?.energyUnit;
  const providedMeals = options?.meals;
  const hasProvidedPrefs = providedEnergyUnit !== undefined && providedMeals !== undefined;
  const preferences = useAsyncResource(
    useCallback(async () => {
      void revision;
      return hasProvidedPrefs ? null : controller.getPreferences();
    }, [controller, hasProvidedPrefs, revision]),
    hasProvidedPrefs ? 'shared-provided-prefs' : 'shared-prefs',
  );
  const meals = useMemo(
    () => providedMeals ?? preferences.value?.mealSections ?? DEFAULT_MEALS,
    [preferences.value?.mealSections, providedMeals],
  );
  const energyUnit = providedEnergyUnit ?? preferences.value?.energyUnit ?? 'kcal';
  const providedEntries = options?.entries;
  const hasProvidedEntries = providedEntries !== undefined;
  const enabled = options?.enabled ?? true;
  const includePins = options?.includePins ?? true;

  const providedEntriesMap = useMemo(() => {
    if (!providedEntries) return null;
    const map = new Map<string, DiaryEntrySnapshot[]>();
    for (const entry of providedEntries) {
      const k = foodKey(entry.food);
      const list = map.get(k);
      if (list) list.push(entry);
      else map.set(k, [entry]);
    }
    return map;
  }, [providedEntries]);

  const shared = useAsyncResource(useCallback(async () => {
    void revision;
    if (!enabled) return null;
    const [globalUnitsRes, dayDataRes, pinnedRowRes, savedMealsRes, learnedRowsRes] = await Promise.allSettled([
      controller.deps.library.listUserFoodUnits(GLOBAL_UNITS),
      hasProvidedEntries ? Promise.resolve(null) : controller.deps.diary.getDiaryDay(targetDate),
      includePins
        ? controller.deps.userDb.getFirstAsync<{ value_json: string }>('SELECT value_json FROM preferences WHERE key=?', PIN_KEY)
        : Promise.resolve(null),
      includePins ? controller.listMealTemplates() : Promise.resolve(null),
      controller.deps.library.listAllLearnedPortions(),
    ]);

    const errors: string[] = [];
    const readError = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

    const globalUnits = globalUnitsRes.status === 'fulfilled' ? globalUnitsRes.value : EMPTY_UNITS;
    if (globalUnitsRes.status === 'rejected') errors.push(readError(globalUnitsRes.reason));

    const entriesByFoodKey = new Map<string, DiaryEntrySnapshot[]>();
    if (dayDataRes.status === 'fulfilled') {
      for (const entry of dayDataRes.value?.entries ?? []) {
        const k = foodKey(entry.food);
        const list = entriesByFoodKey.get(k);
        if (list) list.push(entry);
        else entriesByFoodKey.set(k, [entry]);
      }
    } else {
      errors.push(readError(dayDataRes.reason));
    }

    const learnedByFoodKey = new Map<string, Quantity[]>();
    if (learnedRowsRes.status === 'fulfilled') {
      for (const item of learnedRowsRes.value) {
        const list = learnedByFoodKey.get(item.food_key);
        const qty = { amount: item.amount, unit: item.unit };
        if (list) list.push(qty);
        else learnedByFoodKey.set(item.food_key, [qty]);
      }
    } else {
      errors.push(readError(learnedRowsRes.reason));
    }

    let pinIds = EMPTY_STRING_SET;
    let pinValid = false;
    let savedMealPins = EMPTY_STRING_SET;
    let savedMealsValid = false;
    if (includePins) {
      if (pinnedRowRes.status === 'fulfilled') {
        const parsed = parsePinIdList(pinnedRowRes.value?.value_json);
        pinIds = parsed.pinIds;
        pinValid = parsed.valid;
        if (!parsed.valid) errors.push('Saved pins could not be read.');
      } else {
        errors.push(readError(pinnedRowRes.reason));
      }

      if (savedMealsRes.status === 'fulfilled' && savedMealsRes.value) {
        savedMealPins = new Set<string>(savedMealsRes.value.filter(item => item.pinned).map(item => 'meal:' + item.id));
        savedMealsValid = true;
      } else if (savedMealsRes.status === 'rejected') {
        errors.push(readError(savedMealsRes.reason));
      }
    }

    return {
      globalUnits,
      entriesByFoodKey,
      pinReady: includePins && pinValid && savedMealsValid,
      pinIds,
      savedMealPins,
      learnedByFoodKey,
      warning: errors[0] ?? null,
    };
  }, [controller, enabled, hasProvidedEntries, includePins, revision, targetDate]), `library-shared:${enabled ? targetDate : 'idle'}:${hasProvidedEntries ? 'provided' : 'fetched'}:${includePins ? 'pins' : 'nopins'}`);

  const sharedContext = useMemo<LibrarySharedContext>(() => ({
    ready: true,
    pinReady: Boolean(shared.value?.pinReady),
    globalUnits: shared.value?.globalUnits ?? EMPTY_UNITS,
    entriesByFoodKey: providedEntriesMap ?? shared.value?.entriesByFoodKey ?? EMPTY_ENTRIES_MAP,
    pinIds: shared.value?.pinIds ?? EMPTY_STRING_SET,
    savedMealPins: shared.value?.savedMealPins ?? EMPTY_STRING_SET,
    learnedByFoodKey: shared.value?.learnedByFoodKey ?? EMPTY_LEARNED_MAP,
    energyUnit,
    meals,
  }), [energyUnit, meals, providedEntriesMap, shared.value]);

  return { sharedContext, error: shared.error ?? shared.value?.warning ?? null, preferences };
}

export function FoodSectionLabel({
  label,
  meta,
  onPress,
}: {
  label: string;
  meta?: string | undefined;
  onPress?: (() => void) | undefined;
}) {
  const inner = (
    <View style={styles.sectionHeaderRow}>
      <Text accessibilityRole="header" style={styles.sectionText}>{label}</Text>
      {meta ? <Text style={styles.sectionMeta}>{meta}</Text> : null}
    </View>
  );
  if (onPress) {
    return (
      <Pressable accessibilityRole="button" accessibilityLabel={`Dismiss active editor from ${label}`} onPress={onPress} style={styles.section}>
        {inner}
      </Pressable>
    );
  }
  return (
    <View style={styles.section}>
      {inner}
    </View>
  );
}

export interface UsePaginatedFoodSearchOptions {
  debounceMs?: number | undefined;
  kind?: SearchKind | undefined;
  config?: SearchDisclosureConfig | undefined;
  disableTypoCorrection?: boolean | undefined;
  paused?: boolean | undefined;
}

export interface ShowMoreRequest {
  bucket: SearchBucket;
  revealCount: number;
  hasMoreFromSource: boolean;
  needsMoreFromSource: boolean;
}

const EMPTY_SEARCH_CANDIDATES: SearchCandidate[] = [];
const EMPTY_FAILED_PACK_IDS: string[] = [];
const EMPTY_CATALOG_RESULT: CatalogSearchResult = {
  yours: EMPTY_SEARCH_CANDIDATES,
  database: EMPTY_SEARCH_CANDIDATES,
  hasMoreYours: false,
  hasMoreDatabase: false,
};

/**
 * Shared progressive catalog search hook for Library and Add-Meal search.
 * Persists resets whenever the normalized query or kind filter changes, keeps
 * committed disclosure caps intact if a page fetch fails, and guards against
 * duplicate or stale page requests.
 */
export function usePaginatedFoodSearch(
  query: string,
  options?: UsePaginatedFoodSearchOptions,
) {
  const { controller } = useAppRuntime();
  const revision = controller.getRevision();
  const debounceMs = options?.debounceMs ?? 100;
  const kind: SearchKind = options?.kind ?? 'all';
  const disableTypoCorrection = Boolean(options?.disableTypoCorrection);
  const paused = Boolean(options?.paused);
  const yoursInitial = options?.config?.yoursInitial;
  const yoursStep = options?.config?.yoursStep;
  const databaseInitial = options?.config?.databaseInitial;
  const databaseStep = options?.config?.databaseStep;
  const fetchStep = options?.config?.fetchStep;
  const config = useMemo(
    () => normalizeSearchDisclosureConfig({ yoursInitial, yoursStep, databaseInitial, databaseStep, fetchStep }),
    [databaseInitial, databaseStep, fetchStep, yoursInitial, yoursStep],
  );
  const normalized = query.trim();
  const debounced = useDebouncedValue(normalized, debounceMs);
  const debouncing = normalized !== debounced;
  const activeScopeKey = makeSearchScopeKey(normalized, kind, disableTypoCorrection);
  const debouncedScopeKey = makeSearchScopeKey(debounced, kind, disableTypoCorrection);

  const [pagination, setPagination] = useState<PaginatedSearchState>(
    () => createPaginatedSearchState(normalized, kind, config, disableTypoCorrection),
  );
  const [lastRevision, setLastRevision] = useState(revision);
  const [wasPaused, setWasPaused] = useState(paused);
  let syncedPagination = syncPaginatedSearchScope(pagination, normalized, kind, config, disableTypoCorrection);
  if (revision !== lastRevision) {
    setLastRevision(revision);
    syncedPagination = clearPendingShowMore(syncedPagination);
  }
  if (paused !== wasPaused) {
    setWasPaused(paused);
    if (paused) {
      syncedPagination = clearPendingShowMore(syncedPagination);
    }
  }
  if (syncedPagination !== pagination) {
    setPagination(syncedPagination);
  }

  const [searchState, setSearchState] = useState<{
    scopeKey: string;
    revision: number;
    value: CatalogSearchResult | undefined;
    error: string | null;
    loading: boolean;
  }>({
    scopeKey: '',
    revision,
    value: EMPTY_CATALOG_RESULT,
    error: null,
    loading: false,
  });

  const paginationRef = useRef(syncedPagination);
  const activeScopeKeyRef = useRef(activeScopeKey);
  const committedLimitRef = useRef<{ scopeKey: string; limit: number }>({
    scopeKey: '',
    limit: config.fetchStep,
  });
  // Decouple main-search and load-more generations so transient pre-debounce scope changes
  // or rejected Show more fetches can never strand an in-flight main/revision search.
  const mainRunIdRef = useRef(0);
  const loadMoreRunIdRef = useRef(0);
  const inFlightLoadMoreRef = useRef(false);
  const mountedRef = useRef(true);

  useLayoutEffect(() => {
    paginationRef.current = syncedPagination;
    if (activeScopeKeyRef.current !== activeScopeKey) {
      activeScopeKeyRef.current = activeScopeKey;
      inFlightLoadMoreRef.current = false;
      loadMoreRunIdRef.current += 1;
    }
  }, [activeScopeKey, syncedPagination]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      mainRunIdRef.current += 1;
      loadMoreRunIdRef.current += 1;
      inFlightLoadMoreRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const runId = ++mainRunIdRef.current;
    loadMoreRunIdRef.current += 1;
    inFlightLoadMoreRef.current = false;

    if (paused) {
      return () => { active = false; };
    }

    if (!debounced) {
      committedLimitRef.current = { scopeKey: '', limit: config.fetchStep };
      return () => { active = false; };
    }

    const fetchLimit = committedLimitRef.current.scopeKey === debouncedScopeKey
      ? committedLimitRef.current.limit
      : config.fetchStep;
    if (committedLimitRef.current.scopeKey !== debouncedScopeKey) {
      committedLimitRef.current = { scopeKey: debouncedScopeKey, limit: config.fetchStep };
    }

    controller
      .search(debounced, {
        limit: fetchLimit,
        ...(kind !== 'all' ? { kind } : {}),
        ...(disableTypoCorrection ? { disableTypoCorrection: true } : {}),
      })
      .then(result => {
        if (!active || !mountedRef.current || mainRunIdRef.current !== runId) return;
        committedLimitRef.current = { scopeKey: debouncedScopeKey, limit: fetchLimit };
        setSearchState({ scopeKey: debouncedScopeKey, revision, value: result, error: null, loading: false });
      })
      .catch(reason => {
        if (!active || !mountedRef.current || mainRunIdRef.current !== runId) return;
        setSearchState(prev => ({
          scopeKey: debouncedScopeKey,
          revision,
          value: prev.scopeKey === debouncedScopeKey ? prev.value : undefined,
          error: reason instanceof Error ? reason.message : String(reason),
          loading: false,
        }));
      });

    return () => { active = false; };
  }, [config.fetchStep, controller, debounced, debouncedScopeKey, disableTypoCorrection, kind, paused, revision]);

  const resolvedEmpty = !debounced;
  const isMainRefreshing = !paused && !resolvedEmpty
    && (searchState.scopeKey !== debouncedScopeKey || searchState.revision !== revision || searchState.loading);

  const showMore = useCallback((request: ShowMoreRequest) => {
    if (paused || debouncing || inFlightLoadMoreRef.current) return;
    const { state: nextState, fetchTargetLimit } = planShowMoreTransition(
      paginationRef.current,
      normalized,
      kind,
      request.bucket,
      {
        revealCount: request.revealCount,
        hasMoreFromSource: request.hasMoreFromSource,
        needsMoreFromSource: request.needsMoreFromSource,
        config,
        exactOnly: disableTypoCorrection,
      },
    );
    // Do not start a source-backed page fetch while a main/revision refresh is settling.
    if (fetchTargetLimit !== null && isMainRefreshing) return;
    paginationRef.current = nextState;
    setPagination(nextState);
    if (fetchTargetLimit === null) return;

    inFlightLoadMoreRef.current = true;
    const loadMoreRunId = ++loadMoreRunIdRef.current;
    const requestScopeKey = debouncedScopeKey;
    const requestRevision = revision;
    controller
      .search(debounced, {
        limit: fetchTargetLimit,
        ...(kind !== 'all' ? { kind } : {}),
        ...(disableTypoCorrection ? { disableTypoCorrection: true } : {}),
      })
      .then(result => {
        if (
          !mountedRef.current
          || loadMoreRunIdRef.current !== loadMoreRunId
          || activeScopeKeyRef.current !== requestScopeKey
        ) return;
        inFlightLoadMoreRef.current = false;
        // Preserve previously visible database rows and committed caps if any pack fails on load-more.
        if (request.bucket === 'database' && (result.failedPackIds?.length ?? 0) > 0) {
          setPagination(prev => failShowMore(prev, requestScopeKey, 'Some food packs are unavailable.'));
          return;
        }
        committedLimitRef.current = { scopeKey: requestScopeKey, limit: fetchTargetLimit };
        setSearchState({ scopeKey: requestScopeKey, revision: requestRevision, value: result, error: null, loading: false });
        setPagination(prev => commitShowMore(prev, requestScopeKey, fetchTargetLimit));
      })
      .catch(reason => {
        if (
          !mountedRef.current
          || loadMoreRunIdRef.current !== loadMoreRunId
          || activeScopeKeyRef.current !== requestScopeKey
        ) return;
        inFlightLoadMoreRef.current = false;
        const message = reason instanceof Error ? reason.message : String(reason);
        setPagination(prev => failShowMore(prev, requestScopeKey, message));
      });
  }, [config, controller, debounced, debouncedScopeKey, debouncing, disableTypoCorrection, isMainRefreshing, kind, normalized, paused, revision]);

  const reset = useCallback(() => {
    loadMoreRunIdRef.current += 1;
    inFlightLoadMoreRef.current = false;
    committedLimitRef.current = { scopeKey: '', limit: config.fetchStep };
    const initial = createPaginatedSearchState('', kind, config);
    paginationRef.current = initial;
    setPagination(initial);
  }, [config, kind]);

  const effectiveKey = resolvedEmpty ? '' : searchState.scopeKey;
  const effectiveValue = resolvedEmpty ? EMPTY_CATALOG_RESULT : searchState.value;
  const effectiveError = resolvedEmpty ? null : searchState.error;
  const effectiveLoading = isMainRefreshing;
  const loadingBucket = syncedPagination.pendingRequest?.scopeKey === activeScopeKey
    ? syncedPagination.pendingRequest.bucket
    : null;
  const failedRequest = syncedPagination.failedRequest?.scopeKey === activeScopeKey
    ? syncedPagination.failedRequest
    : null;

  return {
    scopeKey: activeScopeKey,
    key: effectiveKey,
    debouncing,
    loading: effectiveLoading,
    loadingMore: loadingBucket !== null,
    loadingBucket,
    failedRequest,
    error: effectiveError,
    failedPackIds: effectiveValue?.failedPackIds ?? EMPTY_FAILED_PACK_IDS,
    query: normalized,
    yours: effectiveValue?.yours ?? EMPTY_SEARCH_CANDIDATES,
    database: effectiveValue?.database ?? EMPTY_SEARCH_CANDIDATES,
    hasMoreYours: effectiveValue?.hasMoreYours ?? false,
    hasMoreDatabase: effectiveValue?.hasMoreDatabase ?? false,
    correctedQuery: effectiveValue?.correctedQuery ?? null,
    requestedQuantity: effectiveValue?.requestedQuantity ?? null,
    disclosure: syncedPagination.disclosure,
    config,
    showMore,
    reset,
  };
}

type LivePreviewState = { quantity: Quantity; nutrients: NutrientProfile | undefined } | null;

function sameLivePreview(a: LivePreviewState, b: LivePreviewState): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.quantity.amount === b.quantity.amount &&
    a.quantity.unit === b.quantity.unit &&
    a.nutrients?.kcal === b.nutrients?.kcal &&
    a.nutrients?.protein_g === b.nutrients?.protein_g &&
    a.nutrients?.carbs_g === b.nutrients?.carbs_g &&
    a.nutrients?.fat_g === b.nutrients?.fat_g
  );
}

export function FoodRow({
  candidate,
  expanded,
  onToggle,
  onClose,
  onAdded,
  onSubmitAdd,
  onBeforeOpenDetail,
  disabled = false,
  allowSwipeToPin = false,
  preferDefaultPortion = false,
  requestedQuantity = null,
  resetPortionOnCollapse = false,
  meal,
  date,
  searchResult = false,
  shared,
  onEnsureVisible,
}: {
  candidate: SearchCandidate;
  expanded: boolean;
  onToggle: () => void;
  onClose?: () => void;
  onAdded?: ((meals: string[]) => void) | undefined;
  onSubmitAdd?: ((input: FoodAddSubmission) => Promise<SessionGuardedAddResult>) | undefined;
  onBeforeOpenDetail?: (() => void) | undefined;
  disabled?: boolean | undefined;
  allowSwipeToPin?: boolean | undefined;
  preferDefaultPortion?: boolean | undefined;
  requestedQuantity?: Quantity | null | undefined;
  resetPortionOnCollapse?: boolean | undefined;
  meal: string;
  date?: string;
  searchResult?: boolean;
  shared?: LibrarySharedContext | undefined;
  onEnsureVisible?: ((node: ComponentRef<typeof View> | null) => void) | undefined;
}) {
  const { food: candidateFood } = candidate;
  const [updatedFood, setUpdatedFood] = useState<{ base: FoodRecord; food: FoodRecord } | null>(null);
  const key = foodKey(candidateFood);
  const original = updatedFood?.base === candidateFood ? updatedFood.food : candidateFood;
  const { controller } = useAppRuntime();
  const hasShared = shared !== undefined;
  const ownPreferences = useAsyncResource(
    useCallback(async () => (hasShared ? null : controller.getPreferences()), [controller, hasShared]),
    hasShared ? 'shared-prefs' : 'row-prefs',
  );
  const energyUnit = shared?.energyUnit ?? ownPreferences.value?.energyUnit ?? 'kcal';
  const mealSections = shared?.meals ?? ownPreferences.value?.mealSections;
  const [livePreview, setLivePreviewRaw] = useState<LivePreviewState>(null);
  const setLivePreview = useCallback((next: LivePreviewState) => {
    setLivePreviewRaw(prev => (sameLivePreview(prev, next) ? prev : next));
  }, []);
  const targetDate = date ?? localDate();
  const requestedScope = requestedQuantity ? `${requestedQuantity.amount}:${requestedQuantity.unit}` : '';
  const portionScope = `${meal}:${targetDate}:${preferDefaultPortion ? 'default' : 'usual'}:${requestedScope}`;
  const [prevPortionScope, setPrevPortionScope] = useState(portionScope);
  const [chosenState, setChosenState] = useState<{ scope: string; quantity: Quantity } | null>(null);
  if (portionScope !== prevPortionScope) {
    setPrevPortionScope(portionScope);
    const reconciled = reconcilePortionChoiceScope(chosenState, prevPortionScope, portionScope);
    if (reconciled !== chosenState) setChosenState(reconciled);
    if (livePreview !== null) setLivePreviewRaw(null);
  }
  const [expandSession, setExpandSession] = useState(0);
  const [wasExpanded, setWasExpanded] = useState(expanded);
  if (expanded !== wasExpanded) {
    setWasExpanded(expanded);
    if (expanded) {
      setExpandSession(current => current + 1);
    } else if (resetPortionOnCollapse && chosenState !== null) {
      setChosenState(null);
    }
  }
  const chosen = chosenState?.scope === portionScope ? chosenState.quantity : null;
  const setChosen = useCallback((next: Quantity) => {
    setChosenState({ scope: portionScope, quantity: next });
  }, [portionScope]);
  const action = useAction();
  const revision = controller.getRevision();

  const rowMeta = useAsyncResource(useCallback(async () => {
    void revision;
    if (hasShared) return null;
    const [globalUnitsRes, learnedRes, dayDataRes, pinsRes, savedRes] = await Promise.allSettled([
      controller.deps.library.listUserFoodUnits(GLOBAL_UNITS),
      controller.deps.library.listLearnedPortions(key),
      controller.deps.diary.getDiaryDay(targetDate),
      allowSwipeToPin
        ? controller.deps.userDb.getFirstAsync<{ value_json: string }>('SELECT value_json FROM preferences WHERE key=?', PIN_KEY)
        : Promise.resolve(null),
      allowSwipeToPin && kindOf(candidateFood) === 'meal'
        ? controller.getMealTemplate(candidateFood.id.slice(5))
        : Promise.resolve(null),
    ]);
    const parsedPins = allowSwipeToPin && pinsRes.status === 'fulfilled'
      ? parsePinIdList(pinsRes.value?.value_json)
      : { pinIds: EMPTY_STRING_SET, valid: false };
    const saved = savedRes.status === 'fulfilled' ? savedRes.value : null;
    return {
      learned: learnedRes.status === 'fulfilled' ? learnedRes.value : undefined,
      fallbackGlobalUnits: globalUnitsRes.status === 'fulfilled' ? globalUnitsRes.value : EMPTY_UNITS,
      fallbackEntries: dayDataRes.status === 'fulfilled'
        ? (dayDataRes.value?.entries.filter(entry => foodKey(entry.food) === key) ?? [])
        : [],
      fallbackPinReady: allowSwipeToPin && parsedPins.valid && savedRes.status === 'fulfilled',
      fallbackPinned: saved?.pinned ?? parsedPins.pinIds.has(key),
    };
  }, [allowSwipeToPin, candidateFood, controller, hasShared, key, revision, targetDate]), `${key}:${hasShared ? 'shared' : targetDate}:${allowSwipeToPin ? 'pins' : 'nopins'}`);

  const globalUnits = shared ? shared.globalUnits : rowMeta.value?.fallbackGlobalUnits;
  const food = useMemo(
    () => (globalUnits && globalUnits.length > 0 ? withUnits(original, globalUnits) : original),
    [globalUnits, original],
  );
  const validUnits = useMemo(() => availableUnits(food), [food]);
  const requestedPortion = useMemo(
    () => resolveRequestedPortionForFood(food, requestedQuantity, validUnits),
    [food, requestedQuantity, validUnits],
  );
  const learnedList = shared ? shared.learnedByFoodKey.get(key) : rowMeta.value?.learned;
  const learnedPortion = useMemo(() => {
    if (!learnedList?.length) return null;
    const usual = learnedList.find(item => validUnits.includes(item.unit));
    return usual ? { amount: usual.amount, unit: usual.unit } : null;
  }, [learnedList, validUnits]);
  const safeChosen = useMemo(
    () => (chosen && validUnits.includes(chosen.unit) ? chosen : null),
    [chosen, validUnits],
  );
  const pinReady = allowSwipeToPin && (shared ? shared.pinReady : Boolean(rowMeta.value?.fallbackPinReady));
  const sharedEntries = shared ? shared.entriesByFoodKey.get(key) : undefined;
  const fallbackEntries = rowMeta.value?.fallbackEntries;
  const entries = useMemo(
    () => (shared ? (sharedEntries ?? []) : (fallbackEntries ?? [])),
    [fallbackEntries, shared, sharedEntries],
  );
  const loggedMeals = useMemo(() => [...new Set(entries.map(entry => entry.meal))], [entries]);
  const logged = entries.find(entry => entry.meal === meal) ?? entries[0];
  const usualPortion = useMemo(() => usualQuantity(food), [food]);
  const basePortion = useMemo(
    () => resolveRowInitialPortion({
      chosen: safeChosen,
      requestedPortion,
      loggedQuantity: logged?.quantity ?? null,
      learnedPortion,
      usualPortion,
      preferDefaultPortion,
    }),
    [learnedPortion, logged?.quantity, preferDefaultPortion, requestedPortion, safeChosen, usualPortion],
  );
  const localNutrients = useMemo(() => {
    try {
      return calculateNutrition(food, basePortion);
    } catch {
      return undefined;
    }
  }, [basePortion, food]);
  const useLoggedSnapshot = Boolean(!preferDefaultPortion && !safeChosen && !requestedPortion && logged);
  const display = expanded && livePreview ? livePreview.quantity : basePortion;
  const nutrients = expanded && livePreview ? livePreview.nutrients : (useLoggedSnapshot ? logged?.nutrients : localNutrients);
  const pinned = shared
    ? (kindOf(food) === 'meal' ? shared.savedMealPins.has(food.id) : shared.pinIds.has(key))
    : (rowMeta.value?.fallbackPinned ?? false);
  const pin = useCallback(() => {
    if (disabled || !pinReady) return;
    void action.run(() => controller.toggleFoodPin(food, !pinned));
  }, [action, controller, disabled, food, pinReady, pinned]);
  const rowRef = useRef<ComponentRef<typeof View> | null>(null);
  const suppressTapUntilRef = useRef(0);
  const reducedMotion = Boolean(useReducedMotion());
  const detailCharge = useSharedValue(0);
  const detailScale = useSharedValue(1);
  const chevronProgress = useSharedValue(expanded ? 1 : 0);
  const expandProgress = useSharedValue(expanded ? 1 : 0);
  const measuredHeight = useSharedValue(0);
  const [bodyMounted, setBodyMounted] = useState(expanded);
  const [settledOpen, setSettledOpen] = useState(expanded);
  const expandedRef = useRef(expanded);
  const pendingRevealRef = useRef(false);
  const transitionIdRef = useRef(0);
  const onEnsureVisibleRef = useRef(onEnsureVisible);

  useEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);
  useEffect(() => {
    onEnsureVisibleRef.current = onEnsureVisible;
  }, [onEnsureVisible]);

  if (expanded && !bodyMounted) {
    setBodyMounted(true);
  } else if (!expanded && bodyMounted && reducedMotion) {
    setBodyMounted(false);
  }
  if (!expanded && settledOpen) {
    setSettledOpen(false);
  } else if (expanded && reducedMotion && !settledOpen) {
    setSettledOpen(true);
  }

  const notifyExpandedVisible = useCallback((transitionId: number) => {
    if (transitionIdRef.current !== transitionId || !expandedRef.current || !pendingRevealRef.current) return;
    pendingRevealRef.current = false;
    onEnsureVisibleRef.current?.(rowRef.current);
  }, []);

  const finishOpen = useCallback((transitionId: number) => {
    if (transitionIdRef.current !== transitionId || !expandedRef.current) return;
    setSettledOpen(true);
    notifyExpandedVisible(transitionId);
  }, [notifyExpandedVisible]);

  const finishClose = useCallback((transitionId: number) => {
    if (transitionIdRef.current !== transitionId || expandedRef.current) return;
    setBodyMounted(false);
  }, []);

  useEffect(() => {
    const transitionId = ++transitionIdRef.current;
    cancelAnimation(chevronProgress);
    cancelAnimation(expandProgress);
    if (expanded) {
      pendingRevealRef.current = true;
      if (reducedMotion) {
        chevronProgress.set(1);
        expandProgress.set(1);
        if (measuredHeight.value > 0) notifyExpandedVisible(transitionId);
        return;
      }
      chevronProgress.set(withTiming(1, { duration: EXPAND_OPEN_MS, easing: Easing.out(Easing.cubic) }));
      if (measuredHeight.value > 0) {
        expandProgress.set(
          withTiming(
            1,
            { duration: EXPAND_OPEN_MS, easing: Easing.out(Easing.cubic) },
            finished => {
              if (finished) scheduleOnRN(finishOpen, transitionId);
            },
          ),
        );
      }
      return;
    }

    pendingRevealRef.current = false;
    if (reducedMotion) {
      chevronProgress.set(0);
      expandProgress.set(0);
      return;
    }
    chevronProgress.set(withTiming(0, { duration: EXPAND_CLOSE_MS, easing: Easing.out(Easing.cubic) }));
    if (!bodyMounted) {
      expandProgress.set(0);
      return;
    }
    const closeDuration = measuredHeight.value <= 0 ? 0 : EXPAND_CLOSE_MS;
    expandProgress.set(
      withTiming(
        0,
        { duration: closeDuration, easing: Easing.out(Easing.cubic) },
        finished => {
          if (finished) scheduleOnRN(finishClose, transitionId);
        },
      ),
    );
  }, [bodyMounted, chevronProgress, expandProgress, expanded, finishClose, finishOpen, measuredHeight, notifyExpandedVisible, reducedMotion]);

  const handleBodyLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = event.nativeEvent.layout.height;
    if (nextHeight <= 0) return;
    const prevHeight = measuredHeight.value;
    measuredHeight.set(nextHeight);
    if (!expandedRef.current) return;
    const transitionId = transitionIdRef.current;
    if (reducedMotion) {
      if (pendingRevealRef.current) notifyExpandedVisible(transitionId);
      return;
    }
    if (prevHeight <= 0 && expandProgress.value < 0.01) {
      expandProgress.set(
        withTiming(
          1,
          { duration: EXPAND_OPEN_MS, easing: Easing.out(Easing.cubic) },
          finished => {
            if (finished) scheduleOnRN(finishOpen, transitionId);
          },
        ),
      );
    }
  }, [expandProgress, finishOpen, measuredHeight, notifyExpandedVisible, reducedMotion]);

  const startDetailHold = useCallback(() => {
    if (disabled || Date.now() < suppressTapUntilRef.current) return;
    cancelAnimation(detailCharge);
    cancelAnimation(detailScale);
    if (reducedMotion) {
      detailCharge.set(withDelay(HOLD_VISUAL_GRACE_MS, withTiming(1, { duration: 120 })));
      return;
    }
    const chargeMs = HOLD_OPEN_DELAY_MS - HOLD_VISUAL_GRACE_MS;
    detailCharge.set(withDelay(HOLD_VISUAL_GRACE_MS, withTiming(1, { duration: chargeMs, easing: Easing.out(Easing.cubic) })));
    detailScale.set(withDelay(HOLD_VISUAL_GRACE_MS, withTiming(0.982, { duration: chargeMs, easing: Easing.out(Easing.cubic) })));
  }, [detailCharge, detailScale, disabled, reducedMotion]);
  const cancelDetailHold = useCallback(() => {
    cancelAnimation(detailCharge);
    cancelAnimation(detailScale);
    detailCharge.set(withTiming(0, { duration: 150, easing: Easing.out(Easing.cubic) }));
    detailScale.set(reducedMotion ? 1 : withSpring(1, { damping: 22, stiffness: 340, mass: 0.7 }));
  }, [detailCharge, detailScale, reducedMotion]);
  const handleSwipeStart = useCallback(() => {
    suppressTapUntilRef.current = Infinity;
    cancelDetailHold();
  }, [cancelDetailHold]);
  const handleSwipeEnd = useCallback(() => {
    if (suppressTapUntilRef.current === Infinity) {
      suppressTapUntilRef.current = Date.now() + 260;
    }
  }, []);
  const openFullDetail = useCallback(() => {
    if (disabled || Date.now() < suppressTapUntilRef.current) return;
    onBeforeOpenDetail?.();
    hapticMedium();
    cancelAnimation(detailCharge);
    cancelAnimation(detailScale);
    detailCharge.set(withTiming(0, { duration: 180 }));
    if (!reducedMotion) {
      detailScale.set(withSequence(
        withTiming(1.018, { duration: 95, easing: Easing.out(Easing.cubic) }),
        withSpring(1, { damping: 20, stiffness: 320, mass: 0.75 }),
      ));
    }
    const validAmount = Number.isFinite(display.amount) && display.amount > 0;
    router.push({
      pathname: '/food',
      params: {
        id: food.id,
        ...(food.source_pack_id ? { packId: food.source_pack_id } : {}),
        meal,
        date: targetDate,
        ...(validAmount ? { amount: String(display.amount), unit: display.unit } : {}),
      },
    });
  }, [detailCharge, detailScale, disabled, display.amount, display.unit, food.id, food.source_pack_id, meal, onBeforeOpenDetail, reducedMotion, targetDate]);
  const cardScaleStyle = useAnimatedStyle(() => ({
    transform: [{ scale: detailScale.value }],
  }));
  const holdWashStyle = useAnimatedStyle(() => ({
    opacity: detailCharge.value,
  }));
  const holdRingStyle = useAnimatedStyle(() => ({
    opacity: detailCharge.value,
    transform: [{ scale: interpolate(detailCharge.value, [0, 1], [1.18, 1]) }],
  }));
  const holdBarStyle = useAnimatedStyle(() => ({
    opacity: detailCharge.value > 0.01 ? 1 : 0,
    width: `${detailCharge.value * 100}%`,
  }));
  const chevronStyle = useAnimatedStyle(() => ({
    opacity: interpolate(chevronProgress.value, [0, 1], [0.55, 0.85], Extrapolation.CLAMP),
    transform: [{ rotate: `${interpolate(chevronProgress.value, [0, 1], [0, 90], Extrapolation.CLAMP)}deg` }],
  }));
  const expandContainerStyle = useAnimatedStyle(() => {
    const progress = expandProgress.value;
    const height = measuredHeight.value;
    if (progress >= 0.999) {
      return { height: 'auto' as const, opacity: 1, overflow: 'visible' as const };
    }
    if (height <= 0) {
      return { height: 0, opacity: 0, overflow: 'hidden' as const };
    }
    return {
      height: progress * height,
      opacity: interpolate(progress, [0, 0.35, 1], [0, 0.72, 1], Extrapolation.CLAMP),
      overflow: 'hidden' as const,
    };
  });
  const source = searchResult || food.brand ? foodSource(food, candidate.sourceLabel) : '';
  const rowHeader = (
    <>
      <Animated.View pointerEvents="none" style={[styles.holdWash, holdWashStyle]} />
      <View style={styles.row}>
        <Pressable
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={foodRowLabel((expanded ? 'Collapse ' : 'Add ') + food.name, source, labelOf(display), energy(nutrients?.kcal, energyUnit), loggedMeals)}
          accessibilityHint={pinReady
            ? `Tap to choose portion and meal, hold for full nutrition, or slide right to ${pinned ? 'unpin' : 'pin'}`
            : 'Tap to choose portion and meal, or hold for full nutrition'}
          accessibilityState={{ expanded, disabled }}
          accessibilityActions={[
            { name: 'longpress', label: 'Open full nutrition and actions' },
            ...(pinReady ? [{ name: 'togglePin', label: pinned ? 'Unpin food' : 'Pin food' }] : []),
          ]}
          onAccessibilityAction={event => {
            if (disabled) return;
            if (event.nativeEvent.actionName === 'longpress') openFullDetail();
            else if (event.nativeEvent.actionName === 'togglePin' && pinReady && !action.busy) {
              hapticLight();
              pin();
            }
          }}
          delayLongPress={HOLD_OPEN_DELAY_MS}
          onPressIn={startDetailHold}
          onPressOut={cancelDetailHold}
          onLongPress={openFullDetail}
          onPress={() => {
            if (disabled || Date.now() < suppressTapUntilRef.current) return;
            hapticSelection();
            onToggle();
          }}
          style={styles.rowBody}
        >
          <View style={styles.iconCol}>
            <View style={styles.glyphWell}>
              <View style={styles.glyphOrbit} pointerEvents="none">
                <HoldOrbitMark size={32} />
              </View>
              <Animated.View pointerEvents="none" style={[styles.glyphChargeRing, holdRingStyle]} />
              <DoopIcon name={inferFoodGlyph(food.name, kindOf(food))} size={19} color={colors.muted} />
            </View>
          </View>
          <View style={styles.rowCopy}>
            <Text numberOfLines={1} style={styles.rowName}>{food.name}</Text>
            <Text style={styles.meta}>
              {source ? `${source} · ` : ''}
              {labelOf(display)}
              {loggedMeals.length ? <> · <Text style={styles.loggedMeal}>In {loggedMeals.join(', ')}</Text></> : null}
            </Text>
          </View>
          <Text style={styles.rowKcal}>{number(energyValue(nutrients?.kcal, energyUnit))}</Text>
          <Animated.View style={[styles.rowChevron, chevronStyle]}>
            <DoopIcon name="chevronRight" size={15} color={colors.muted} />
          </Animated.View>
        </Pressable>
        {!bodyMounted && <View style={styles.rowRule} />}
      </View>
      <View pointerEvents="none" style={styles.holdTrack}>
        <Animated.View style={[styles.holdProgress, holdBarStyle]} />
      </View>
    </>
  );
  const rowExpandedBody = bodyMounted ? (
    <Animated.View pointerEvents={expanded ? 'auto' : 'none'} style={expandContainerStyle}>
      <View
        onLayout={handleBodyLayout}
        style={settledOpen ? undefined : styles.expandMeasureInner}
      >
        <PortionEditor
          key={`${expandSession}:${portionScope}`}
          food={food}
          meal={meal}
          date={targetDate}
          quantity={basePortion}
          onQuantityChange={setChosen}
          onFoodChange={next => setUpdatedFood({ base: candidateFood, food: next })}
          onPreviewChange={setLivePreview}
          entries={entries}
          disabled={disabled}
          energyUnit={energyUnit}
          mealSections={mealSections}
          onClose={onClose ?? onToggle}
          onSubmitAdd={onSubmitAdd}
          onAdded={addedMeals => {
            if (onAdded) onAdded(addedMeals);
            else if (onClose) onClose();
            else if (expanded) onToggle();
          }}
          onDetailHoldStart={startDetailHold}
          onDetailHoldEnd={cancelDetailHold}
          onDetailHoldOpen={openFullDetail}
          onEnsureVisible={onEnsureVisible}
        />
      </View>
    </Animated.View>
  ) : null;
  return <View ref={rowRef} collapsable={false} style={[styles.item, expanded && { zIndex: 10 }]}>
    {allowSwipeToPin ? (
      <SwipeToPinRow
        pinned={pinned}
        disabled={disabled || action.busy || !pinReady}
        onTogglePin={pin}
        onSwipeStart={handleSwipeStart}
        onSwipeEnd={handleSwipeEnd}
        cardStyle={[styles.cardShell, cardScaleStyle]}
        header={rowHeader}
        expandedBody={rowExpandedBody}
      />
    ) : (
      <Animated.View style={[styles.cardShell, cardScaleStyle]}>
        {rowHeader}
        {rowExpandedBody}
      </Animated.View>
    )}
    <ErrorMessage message={action.error ?? rowMeta.error} />
  </View>;
}

export interface FoodSearchSectionsProps {
  query?: string | undefined;
  yours: readonly SearchCandidate[];
  database: readonly SearchCandidate[];
  hasMoreYours?: boolean | undefined;
  hasMoreDatabase?: boolean | undefined;
  disclosure?: SearchDisclosureState | undefined;
  disclosureConfig?: SearchDisclosureConfig | undefined;
  onShowMore?: ((request: ShowMoreRequest) => void) | undefined;
  loadingBucket?: SearchBucket | null | undefined;
  failedRequest?: FailedPageRequest | null | undefined;
  failedPackIds?: readonly string[] | undefined;
  meal: string;
  date: string;
  shared: LibrarySharedContext;
  expandedKey: string | null;
  onToggleKey: (key: string) => void;
  onCloseKey?: ((key: string) => void) | undefined;
  onAdded?: ((meals: string[]) => void) | undefined;
  onSubmitAdd?: ((input: FoodAddSubmission) => Promise<SessionGuardedAddResult>) | undefined;
  onBeforeOpenDetail?: (() => void) | undefined;
  onDismissInline?: (() => void) | undefined;
  onEnsureVisible?: ((node: ComponentRef<typeof View> | null) => void) | undefined;
  disabled?: boolean | undefined;
  allowSwipeToPin?: boolean | undefined;
  preferDefaultPortion?: boolean | undefined;
  requestedQuantity?: Quantity | null | undefined;
  resetPortionOnCollapse?: boolean | undefined;
  searchResult?: boolean | undefined;
  yoursLabel?: string | undefined;
  databaseLabel?: string | undefined;
}

function ShowMorePill({
  label,
  sectionTitle,
  loading,
  error,
  disabled,
  onPress,
}: {
  label: string;
  sectionTitle: string;
  loading: boolean;
  error?: string | null | undefined;
  disabled: boolean;
  onPress: () => void;
}) {
  const isDisabled = disabled || loading;
  const visibleLabel = loading ? 'Loading more…' : error ? `Retry · ${label}` : label;
  const spokenLabel = loading
    ? `Loading more in ${sectionTitle}`
    : error
      ? `Retry loading more in ${sectionTitle}`
      : `${label} in ${sectionTitle}`;
  return (
    <View style={styles.showMoreWrap}>
      {error ? <ErrorMessage message={error} /> : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={spokenLabel}
        accessibilityState={{ busy: loading, disabled: isDisabled }}
        disabled={isDisabled}
        onPress={() => {
          hapticSelection();
          onPress();
        }}
        style={({ pressed }) => [
          styles.showMorePill,
          isDisabled && styles.showMorePillDisabled,
          pressed && !isDisabled && styles.showMorePillPressed,
        ]}
      >
        {loading ? <ActivityIndicator size="small" color={colors.accent} /> : null}
        <Text style={styles.showMoreText}>{visibleLabel}</Text>
        {!loading ? <DoopIcon name="chevronDown" size={13} color={colors.accent} /> : null}
      </Pressable>
    </View>
  );
}

/** Shared grouped search results ("Your items" + "Food database") with section-capped progressive disclosure and Library's inline-expanding FoodRow. */
export function FoodSearchSections({
  query = '',
  yours,
  database,
  hasMoreYours = false,
  hasMoreDatabase = false,
  disclosure,
  disclosureConfig,
  onShowMore,
  loadingBucket = null,
  failedRequest = null,
  failedPackIds,
  meal,
  date,
  shared,
  expandedKey,
  onToggleKey,
  onCloseKey,
  onAdded,
  onSubmitAdd,
  onBeforeOpenDetail,
  onDismissInline,
  onEnsureVisible,
  disabled = false,
  allowSwipeToPin = false,
  preferDefaultPortion = false,
  requestedQuantity = null,
  resetPortionOnCollapse = false,
  searchResult = true,
  yoursLabel = 'Your items',
  databaseLabel = 'Food packs',
}: FoodSearchSectionsProps) {
  const cfg = useMemo(() => normalizeSearchDisclosureConfig(disclosureConfig), [disclosureConfig]);
  const paginated = Boolean(disclosure && onShowMore);
  const activeDisclosure = disclosure ? resolveDisclosureState(disclosure, query.trim(), cfg) : null;
  const yoursSlice = useMemo(
    () => (
      paginated && activeDisclosure
        ? computeBucketDisclosureSlice(yours, activeDisclosure.yoursLimit, hasMoreYours, cfg.yoursStep)
        : null
    ),
    [activeDisclosure, cfg.yoursStep, hasMoreYours, paginated, yours],
  );
  const databaseSlice = useMemo(
    () => (
      paginated && activeDisclosure
        ? computeBucketDisclosureSlice(database, activeDisclosure.databaseLimit, hasMoreDatabase, cfg.databaseStep)
        : null
    ),
    [activeDisclosure, cfg.databaseStep, database, hasMoreDatabase, paginated],
  );
  const visibleYours = yoursSlice ? yoursSlice.visible : yours;
  const visibleDatabase = databaseSlice ? databaseSlice.visible : database;
  const packFailureMessage = failedPackIds && failedPackIds.length > 0
    ? 'Some food packs are unavailable.'
    : null;

  const prevDisclosureRef = useRef<{ query: string; yours: number; database: number }>({
    query: query.trim(),
    yours: visibleYours.length,
    database: visibleDatabase.length,
  });
  useEffect(() => {
    const normalizedQuery = query.trim();
    const prev = prevDisclosureRef.current;
    if (paginated && prev.query === normalizedQuery) {
      if (visibleYours.length > prev.yours && prev.yours > 0) {
        const added = visibleYours.length - prev.yours;
        const detail = yoursSlice?.hasMore
          ? `Showing ${yoursSlice.sectionCountLabel} in ${yoursLabel}.`
          : `Showing all ${visibleYours.length} items in ${yoursLabel}.`;
        AccessibilityInfo.announceForAccessibility(`${added} more ${added === 1 ? 'item' : 'items'} loaded. ${detail}`);
      } else if (visibleDatabase.length > prev.database && prev.database > 0) {
        const added = visibleDatabase.length - prev.database;
        const detail = databaseSlice?.hasMore
          ? `Showing ${databaseSlice.sectionCountLabel} in ${databaseLabel}.`
          : `Showing all ${visibleDatabase.length} items in ${databaseLabel}.`;
        AccessibilityInfo.announceForAccessibility(`${added} more ${added === 1 ? 'item' : 'items'} loaded. ${detail}`);
      }
    }
    prevDisclosureRef.current = {
      query: normalizedQuery,
      yours: visibleYours.length,
      database: visibleDatabase.length,
    };
  }, [
    databaseLabel,
    databaseSlice?.hasMore,
    databaseSlice?.sectionCountLabel,
    paginated,
    query,
    visibleDatabase.length,
    visibleYours.length,
    yoursLabel,
    yoursSlice?.hasMore,
    yoursSlice?.sectionCountLabel,
  ]);

  const renderRow = (candidate: SearchCandidate) => {
    const key = foodKey(candidate.food);
    return (
      <FoodRow
        key={key}
        candidate={candidate}
        meal={meal}
        date={date}
        searchResult={searchResult}
        shared={shared}
        disabled={disabled}
        allowSwipeToPin={allowSwipeToPin}
        preferDefaultPortion={preferDefaultPortion}
        requestedQuantity={requestedQuantity}
        resetPortionOnCollapse={resetPortionOnCollapse}
        expanded={expandedKey === key}
        onEnsureVisible={onEnsureVisible}
        onBeforeOpenDetail={onBeforeOpenDetail}
        onSubmitAdd={onSubmitAdd}
        onAdded={onAdded}
        onClose={() => {
          if (onCloseKey) onCloseKey(key);
          else if (expandedKey === key) onToggleKey(key);
        }}
        onToggle={() => onToggleKey(key)}
      />
    );
  };

  return (
    <>
      {visibleYours.length > 0 && (
        <>
          <FoodSectionLabel
            label={yoursLabel}
            meta={yoursSlice?.sectionCountLabel}
            onPress={onDismissInline}
          />
          {visibleYours.map(renderRow)}
          {yoursSlice?.hasMore && yoursSlice.buttonLabel && onShowMore ? (
            <ShowMorePill
              label={yoursSlice.buttonLabel}
              sectionTitle={yoursLabel}
              loading={loadingBucket === 'yours'}
              error={failedRequest?.bucket === 'yours' ? failedRequest.error : null}
              disabled={disabled || (loadingBucket !== null && loadingBucket !== 'yours')}
              onPress={() => onShowMore({
                bucket: 'yours',
                revealCount: yoursSlice.nextRevealCount,
                hasMoreFromSource: hasMoreYours,
                needsMoreFromSource: yoursSlice.needsMoreFromSource,
              })}
            />
          ) : null}
        </>
      )}
      {visibleDatabase.length > 0 && (
        <>
          <FoodSectionLabel
            label={databaseLabel}
            meta={databaseSlice?.sectionCountLabel}
            onPress={onDismissInline}
          />
          {visibleDatabase.map(renderRow)}
          {databaseSlice?.hasMore && databaseSlice.buttonLabel && onShowMore ? (
            <ShowMorePill
              label={databaseSlice.buttonLabel}
              sectionTitle={databaseLabel}
              loading={loadingBucket === 'database'}
              error={failedRequest?.bucket === 'database' ? failedRequest.error : null}
              disabled={disabled || (loadingBucket !== null && loadingBucket !== 'database')}
              onPress={() => onShowMore({
                bucket: 'database',
                revealCount: databaseSlice.nextRevealCount,
                hasMoreFromSource: hasMoreDatabase,
                needsMoreFromSource: databaseSlice.needsMoreFromSource,
              })}
            />
          ) : null}
        </>
      )}
      {packFailureMessage ? <ErrorMessage message={packFailureMessage} /> : null}
    </>
  );
}

export function NewCustomFood({
  open: controlledOpen,
  onOpenChange,
  onEnsureVisible,
}: {
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  onEnsureVisible?: ((node: ComponentRef<typeof View> | null) => void) | undefined;
} = {}) {
  const { controller } = useAppRuntime();
  const energyUnit = usePreferences().value?.energyUnit ?? 'kcal';
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);
  const setOpen = (next: boolean) => {
    sessionRef.current += 1;
    if (controlledOpen === undefined) setLocalOpen(next);
    onOpenChange?.(next);
  };
  const [name, setName] = useState('');
  const [basis, setBasis] = useState<CustomFoodBasis>('per_100g');
  const [fields, setFields] = useState({ kcal: '', proteinG: '', carbsG: '', fatG: '', fiberG: '' });
  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (!open) {
      setName('');
      setBasis('per_100g');
      setFields({ kcal: '', proteinG: '', carbsG: '', fatG: '', fiberG: '' });
    }
  }
  useEffect(() => {
    sessionRef.current += 1;
  }, [open]);
  useEffect(() => () => {
    mountedRef.current = false;
    sessionRef.current += 1;
  }, []);
  const formRef = useRef<ComponentRef<typeof View> | null>(null);
  const action = useAction();
  const nutrientFields = customFoodNutrientFields(energyUnit, false);
  useEffect(() => {
    if (open) onEnsureVisible?.(formRef.current);
  }, [onEnsureVisible, open]);
  return <View>
    <Pressable accessibilityRole="button" onPress={() => setOpen(!open)} style={styles.recipeLink}>
      <Text style={styles.recipeText}>{open ? 'Close custom food' : '+ New custom food'}</Text>
    </Pressable>
    {open && <View ref={formRef} collapsable={false} style={styles.customForm}>
      <View style={styles.customField}>
        <Text style={styles.customLabel}>NAME</Text>
        <TextInput accessibilityLabel="Food name" placeholder="e.g. Millet cookies" placeholderTextColor={colors.muted} value={name} onChangeText={setName} onFocus={() => onEnsureVisible?.(formRef.current)} style={styles.customInput} />
      </View>
      <SegmentedSwitch options={CUSTOM_FOOD_BASIS_OPTIONS} value={basis} disabled={action.busy} onChange={value => setBasis(value as CustomFoodBasis)} />
      <View style={styles.customGrid}>
        {nutrientFields.map(field => (
          <View key={field.key} style={styles.customCell}>
            <Text style={styles.customLabel}>{field.label.toUpperCase()}</Text>
            <View style={styles.customCellVal}>
              <TextInput accessibilityLabel={`${field.label} (${field.unit})`} placeholder={field.required ? '—' : 'unknown'} placeholderTextColor={colors.muted}
                value={fields[field.key as keyof typeof fields]} keyboardType="decimal-pad" onFocus={() => onEnsureVisible?.(formRef.current)} onChangeText={value => setFields(old => ({ ...old, [field.key]: value }))} style={styles.customCellInput} />
              <Text style={styles.tiny}>{field.unit}</Text>
            </View>
          </View>
        ))}
      </View>
      <ErrorMessage message={action.error} />
      <Pressable accessibilityRole="button" disabled={action.busy} onPress={() => {
        const activeSession = sessionRef.current;
        void action.run(async () => {
          if (!name.trim()) throw new Error('Enter a food name before saving.');
          const nutrients = parseCustomFoodNutrients(fields, energyUnit);
          await controller.saveCustomFood({ id: generateId(), name: name.trim(), basis, prep_state: 'unknown', provenance_kind: 'user', nutrients });
          hapticSuccess();
          if (mountedRef.current && sessionRef.current === activeSession) {
            setName(''); setFields({ kcal: '', proteinG: '', carbsG: '', fatG: '', fiberG: '' }); setOpen(false);
          }
        });
      }} style={[styles.customSave, action.busy && { opacity: 0.45 }]}>
        <Text style={styles.customSaveText}>Save food</Text>
      </Pressable>
    </View>}
  </View>;
}

const styles = StyleSheet.create({
  section: { height: 40, justifyContent: 'flex-end', paddingBottom: 4 },
  sectionHeaderRow: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 },
  sectionText: { ...fontFace('semibold'), fontSize: 12.5, color: 'rgba(169, 177, 214, 0.58)', letterSpacing: 0.25 },
  sectionMeta: { ...fontFace('medium'), ...tabularNums, fontSize: 11.5, color: 'rgba(169, 177, 214, 0.44)' },
  showMoreWrap: { alignItems: 'center', gap: 6, paddingTop: 10, paddingBottom: 6 },
  showMorePill: {
    minHeight: MIN_TOUCH_TARGET,
    minWidth: 148,
    paddingHorizontal: 16,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.surface,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  showMorePillPressed: {
    opacity: 0.78,
    borderColor: colors.accent,
    backgroundColor: 'rgba(122, 162, 247, 0.10)',
  },
  showMorePillDisabled: {
    opacity: 0.55,
  },
  showMoreText: { ...fontFace('semibold'), ...tabularNums, fontSize: 13, color: colors.accent },
  item: { position: 'relative', backgroundColor: colors.ground },
  cardShell: { position: 'relative' },
  holdWash: { position: 'absolute', top: 2, bottom: 2, left: 0, right: 0, borderRadius: radius.r12, backgroundColor: colors.surface, borderWidth: 1, borderColor: 'rgba(122,162,247,0.34)' },
  holdTrack: { position: 'absolute', bottom: 0, left: 38, right: 0, height: 2, overflow: 'hidden', borderRadius: 1 },
  holdProgress: { height: '100%', backgroundColor: colors.accent, borderRadius: 1 },
  row: { minHeight: 68, flexDirection: 'row', alignItems: 'center' },
  rowBody: { flex: 1, minWidth: 0, minHeight: 68, paddingVertical: 6, flexDirection: 'row', alignItems: 'center' },
  iconCol: { width: 38, alignItems: 'flex-start', justifyContent: 'center' },
  glyphWell: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center', marginLeft: -3 },
  glyphOrbit: { position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center' },
  glyphChargeRing: { position: 'absolute', inset: 0, borderRadius: 16, borderWidth: 1.5, borderColor: colors.accent, backgroundColor: 'rgba(122,162,247,0.12)' },
  rowCopy: { flex: 1, minWidth: 0 },
  rowName: { ...fontFace('semibold'), color: colors.ink, fontSize: 17, lineHeight: 21 },
  meta: { ...fontFace('medium'), ...tabularNums, color: colors.muted, fontSize: 14, lineHeight: 18, marginTop: 3 },
  loggedMeal: { ...fontFace('medium'), color: colors.success },
  rowKcal: { marginLeft: 12, marginRight: 6, textAlign: 'right', color: colors.ink, ...fontFace('semibold'), ...tabularNums, fontSize: 17 },
  rowChevron: { width: 20, alignItems: 'center', justifyContent: 'center' },
  rowRule: { position: 'absolute', bottom: 0, left: 38, right: 0, height: 1, backgroundColor: colors.hairline },
  expandMeasureInner: { position: 'absolute', top: 0, left: 0, right: 0 },
  expanded: { position: 'relative', marginLeft: 38, paddingTop: 2, paddingBottom: 18, borderBottomWidth: 1, borderBottomColor: colors.hairline },
  macroBar: { marginTop: 14 },
  macroWordsRow: { flexDirection: 'row', alignItems: 'center', marginTop: 8 },
  macroWords: { flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 14, rowGap: 4 },
  macroWord: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  macroDot: { width: 7, height: 7, borderRadius: 3.5 },
  macroWordText: { ...fontFace('medium'), ...tabularNums, fontSize: 13, color: colors.muted },
  mealGap: { marginTop: 14 },
  addCta: { marginTop: 14, minHeight: 44, paddingHorizontal: 14, borderRadius: radius.r12, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  addCtaDisabled: { backgroundColor: colors.raised, borderWidth: 1, borderColor: colors.hairline, opacity: 0.6 },
  addCtaText: { ...fontFace('bold'), ...tabularNums, fontSize: 14, color: colors.onAccent },
  addCtaTextDisabled: { color: colors.muted },
  footerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginTop: 10 },
  partsLink: { flex: 1, minWidth: 0, minHeight: 44, marginVertical: -10, flexDirection: 'row', alignItems: 'center', gap: 4 },
  partsText: { ...fontFace('medium'), fontSize: 14, color: colors.muted, flexShrink: 1 },
  onAccent: { color: colors.onAccent },
  accent: { color: colors.accent },
  unitForm: { gap: 10 },
  unitEqRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  unitEqLabel: { ...fontFace('semibold'), ...tabularNums, fontSize: 14, color: colors.muted },
  unitEqInput: { height: 40, borderWidth: 1, borderColor: colors.border, borderRadius: radius.r12, backgroundColor: colors.dock, color: colors.ink, ...fontFace('semibold'), fontSize: 14, paddingHorizontal: 10, paddingVertical: 0 },
  unitNameInput: { flex: 1.35, minWidth: 72 },
  unitAmountInput: { flex: 0.9, minWidth: 56, textAlign: 'center', ...tabularNums },
  baseUnitTrigger: { height: 40, minWidth: 56, paddingHorizontal: 10, borderRadius: radius.r12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5 },
  baseUnitTriggerOpen: { borderColor: colors.accent, backgroundColor: 'rgba(122,162,247,0.14)' },
  baseUnitText: { ...fontFace('semibold'), fontSize: 13, color: colors.ink },
  baseUnitMenu: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  baseUnitOption: { height: 34, minWidth: 46, paddingHorizontal: 12, borderRadius: radius.full, borderWidth: 1, borderColor: colors.hairline, backgroundColor: colors.ground, alignItems: 'center', justifyContent: 'center' },
  baseUnitOptionActive: { backgroundColor: colors.accent, borderColor: colors.accent },
  baseUnitOptionText: { ...fontFace('semibold'), fontSize: 12.5, color: colors.muted },
  unitFooterRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  unitPreviewText: { ...fontFace('semibold'), ...tabularNums, fontSize: 12.5, color: colors.accent, flex: 1, minWidth: 0 },
  unitHintText: { ...fontFace('medium'), fontSize: 12, color: colors.muted, flex: 1, minWidth: 0 },
  unitActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  unitCancelBtn: { height: 36, paddingHorizontal: 10, borderRadius: radius.r12, alignItems: 'center', justifyContent: 'center' },
  unitCancelText: { ...fontFace('semibold'), fontSize: 13, color: colors.muted },
  unitSaveBtn: { height: 36, paddingHorizontal: 14, borderRadius: radius.r12, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  unitSaveBtnDisabled: { opacity: 0.4 },
  unitSaveText: { ...fontFace('bold'), fontSize: 13, color: colors.onAccent },
  tiny: { ...fontFace('semibold'), color: colors.muted, fontSize: 10 },
  recipeLink: { minHeight: 44, justifyContent: 'center' },
  recipeText: { ...fontFace('semibold'), fontSize: 13, color: colors.accent },
  customForm: { gap: 12, paddingTop: 6, paddingBottom: 14, borderTopWidth: 1, borderTopColor: colors.hairline },
  customField: { borderBottomWidth: 1, borderBottomColor: colors.hairline, paddingVertical: 6, gap: 3 },
  customLabel: { ...fontFace('semibold'), fontSize: 10, letterSpacing: 0.7, color: colors.muted },
  customInput: { ...fontFace('semibold'), fontSize: 15, color: colors.ink, paddingVertical: 4 },
  customGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  customCell: { width: '31.2%', minHeight: 54, borderRadius: radius.r12, borderWidth: 1, borderColor: colors.hairline, backgroundColor: colors.surface, paddingHorizontal: 10, paddingVertical: 7, justifyContent: 'space-between' },
  customCellVal: { flexDirection: 'row', alignItems: 'baseline', gap: 3 },
  customCellInput: { ...fontFace('bold'), ...tabularNums, fontSize: 15, color: colors.ink, padding: 0, flex: 1, minWidth: 0 },
  customSave: { height: 44, borderRadius: radius.r12, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center', marginTop: 2 },
  customSaveText: { ...fontFace('bold'), fontSize: 14, color: colors.onAccent },
});
