import { router } from 'expo-router';
import { useCallback, useRef, useState, type ComponentRef, type RefObject } from 'react';
import { Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { packPrompt } from '../../foodLabels';
import { useAppRuntime, useResourceRevision, useAsyncResource, useCatalogSearch, usePreferences } from '../../../app/AppRuntimeContext';
import { scaleNutrients, type NutrientAggregate, type RecipeIngredient } from '../../../domain';
import { GLOBAL_FOOD_UNITS_KEY } from '../../../storage';
import { hapticLight, hapticSelection } from '../../haptics';
import { colors, fontFace, radius, spacing, tabularNums } from '../../tokens';
import { LocalFoodSearchPager, useScrollNodeIntoView } from '../capture';
import { NumericEditor } from '../doop/InlineKeypad';
import { RevealPanel } from '../doop/Motion';
import { DoopIcon } from '../DoopIcons';
import { DottedValue, number, SectionRule } from '../primitives';
import { RecIngredientRow, RecipeHero } from './MealParts';
import {
  formatEnergyDensity,
  isValidRecipeDraft,
  type RecipeDraftShape,
} from './recipeViewMath';

export type RecipeDraft = RecipeDraftShape;
export const validRecipeDraft = isValidRecipeDraft;
export { RecIngredientRow, RecipeHero } from './MealParts';

/** Incomplete keypad input stays local until a valid quantity is applied (also reused by Onboarding & Settings). */
export function NumericField({ label, value, onChange, unit, optional = false, minimum = 0, maximum, integer = false, disabled = false }: {
  label: string; value: number | null; onChange: (value: number | null) => void;
  unit?: string; optional?: boolean; minimum?: number; maximum?: number | undefined; integer?: boolean; disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const numeric = Number(draft);
  const valid = draft.trim() !== '' && Number.isFinite(numeric) && numeric >= minimum && (maximum === undefined || numeric <= maximum) && (!integer || Number.isInteger(numeric));
  const hint = !valid
    ? maximum !== undefined
      ? `Enter ${integer ? 'a whole number' : 'a number'} between ${minimum} and ${maximum}.`
      : `Enter ${integer ? 'a whole number' : 'a number'} of at least ${minimum}.`
    : undefined;
  return <View>
    <Pressable accessibilityRole="button" accessibilityLabel={`Edit ${label}`} accessibilityState={{ expanded: editing, disabled }} disabled={disabled}
      onPress={() => { setDraft(value === null ? '' : String(value)); setEditing(current => !current); }} style={styles.valueButton}>
      <Text style={styles.label}>{label}</Text><DottedValue value={value === null ? 'Not set' : number(value, 2)} {...(unit ? { unit } : {})} size={16} active={editing} />
    </Pressable>
    {editing && (
      <NumericEditor
        value={draft}
        onChange={setDraft}
        unit={unit}
        allowDecimal={!integer}
        maxDecimals={integer ? 0 : 2}
        allowEmpty
        confirmDisabled={disabled || !valid}
        confirmLabel={`Apply ${label}`}
        cancelLabel={`Cancel ${label}`}
        onConfirm={() => {
          if (!valid) return;
          onChange(Number(draft));
          setEditing(false);
        }}
        onCancel={() => setEditing(false)}
        {...(optional ? {
          onClear: () => {
            onChange(null);
            setEditing(false);
          },
          clearLabel: `Clear ${label}`,
        } : {})}
        hint={hint}
        style={{ paddingBottom: 8 }}
      />
    )}
  </View>;
}

/** 1-tap visual yield pills (Weight & Servings) opening NumericEditor directly without double-tap nesting. */
export function RecYieldPills({
  value,
  onChange,
  disabled = false,
  showServings = true,
}: {
  value: RecipeDraft;
  onChange: (value: RecipeDraft) => void;
  disabled?: boolean;
  showServings?: boolean;
}) {
  const [editing, setEditing] = useState<'weight' | 'servings' | null>(null);
  const [draft, setDraft] = useState('');

  const openEditor = (field: 'weight' | 'servings') => {
    if (disabled) return;
    hapticSelection();
    if (editing === field) {
      setEditing(null);
      return;
    }
    const current = field === 'weight' ? value.cooked_weight_g : value.servings_count;
    setDraft(current === null ? '' : String(current));
    setEditing(field);
  };

  const numeric = Number(draft);
  const valid = draft.trim() !== '' && Number.isFinite(numeric) && numeric >= 0.01;
  const hasWeight = value.cooked_weight_g !== null && value.cooked_weight_g > 0;
  const hasServings = value.servings_count !== null && value.servings_count > 0;

  return (
    <View style={styles.yieldBlock}>
      <View style={styles.yieldPillsRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={hasWeight ? `Cooked weight ${number(value.cooked_weight_g, 1)} g` : 'Set cooked weight'}
          accessibilityState={{ expanded: editing === 'weight', disabled }}
          disabled={disabled}
          onPress={() => openEditor('weight')}
          style={({ pressed }) => [
            styles.yieldPill,
            !hasWeight && styles.yieldPillEmpty,
            editing === 'weight' && styles.yieldPillActive,
            pressed && styles.pressed,
          ]}
        >
          <DoopIcon name="scale" size={14} color={editing === 'weight' || hasWeight ? colors.accent : colors.muted} />
          <Text style={[styles.yieldPillText, !hasWeight && styles.yieldPillTextEmpty]}>
            {hasWeight ? `${number(value.cooked_weight_g, 1)} g cooked` : 'Weight'}
          </Text>
        </Pressable>

        {showServings ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={hasServings ? `Serves ${number(value.servings_count, 1)}` : 'Set servings'}
            accessibilityState={{ expanded: editing === 'servings', disabled }}
            disabled={disabled}
            onPress={() => openEditor('servings')}
            style={({ pressed }) => [
              styles.yieldPill,
              !hasServings && styles.yieldPillEmpty,
              editing === 'servings' && styles.yieldPillActive,
              pressed && styles.pressed,
            ]}
          >
            <DoopIcon name="plate" size={14} color={editing === 'servings' || hasServings ? colors.accent : colors.muted} />
            <Text style={[styles.yieldPillText, !hasServings && styles.yieldPillTextEmpty]}>
              {hasServings ? `${number(value.servings_count, 1)} ${value.servings_count === 1 ? 'serving' : 'servings'}` : 'Servings'}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {editing ? (
        <RevealPanel visible direction="down">
          <NumericEditor
            value={draft}
            placeholder={editing === 'weight' ? '1000' : '2'}
            onChange={setDraft}
            unit={editing === 'weight' ? 'g' : 'servings'}
            allowDecimal
            maxDecimals={2}
            allowEmpty
            confirmDisabled={disabled || !valid}
            confirmLabel={editing === 'weight' ? 'Apply cooked weight' : 'Apply servings'}
            cancelLabel="Cancel"
            onConfirm={() => {
              if (!valid) return;
              hapticLight();
              onChange({
                ...value,
                [editing === 'weight' ? 'cooked_weight_g' : 'servings_count']: Number(draft),
              });
              setEditing(null);
            }}
            onCancel={() => setEditing(null)}
            {...((editing === 'weight' ? hasWeight : hasServings) ? {
              onClear: () => {
                hapticSelection();
                onChange({
                  ...value,
                  [editing === 'weight' ? 'cooked_weight_g' : 'servings_count']: null,
                });
                setEditing(null);
              },
              clearLabel: editing === 'weight' ? 'Clear weight' : 'Clear servings',
            } : {})}
            style={styles.yieldEditor}
          />
        </RevealPanel>
      ) : null}
    </View>
  );
}

function IngredientSearch({
  onAdd,
  onClose,
  disabled,
  energyUnit,
}: {
  onAdd: (ingredient: RecipeIngredient) => void;
  onClose: () => void;
  disabled: boolean;
  energyUnit: 'kcal' | 'kJ';
}) {
  const { controller } = useAppRuntime();
  const revision = useResourceRevision('library', 'packs');
  const [query, setQuery] = useState('');
  const [lastAdded, setLastAdded] = useState<string | null>(null);
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const liveQuery = query.trim();
  const prompt = packPrompt(controller.deps.catalog.listMountedPacks());
  const globalUnits = useAsyncResource(
    useCallback(() => {
      void revision;
      return controller.deps.library.listUserFoodUnits(GLOBAL_FOOD_UNITS_KEY);
    }, [controller, revision]),
    'recipe-global-units',
  );
  const search = useCatalogSearch(liveQuery);
  const searchPending = Boolean(liveQuery) && (search.debouncing || search.loading);
  const candidates = liveQuery && search.value ? [...search.value.yours, ...search.value.database] : [];

  return (
    <RevealPanel visible direction="down" style={styles.searchComposer}>
      <View style={styles.searchRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close ingredient search"
          disabled={disabled}
          onPress={() => { Keyboard.dismiss(); onClose(); }}
          style={styles.closeCircle}
        >
          <DoopIcon name="close" size={15} color={colors.muted} />
        </Pressable>
        <TextInput
          ref={inputRef}
          autoFocus
          accessibilityLabel="Search ingredients"
          placeholder="Search ingredient"
          placeholderTextColor={colors.muted}
          selectionColor={colors.accent}
          value={query}
          onChangeText={text => {
            setQuery(text);
            if (text.trim()) setLastAdded(null);
          }}
          editable={!disabled}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          style={styles.searchInput}
        />
        {query.length > 0 && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Clear ingredient search"
            disabled={disabled}
            onPress={() => { setQuery(''); inputRef.current?.focus(); }}
            style={styles.clearBtn}
          >
            <DoopIcon name="close" size={14} color={colors.muted} />
          </Pressable>
        )}
      </View>
      {lastAdded && !liveQuery ? (
        <View style={styles.addedPill}>
          <DoopIcon name="check" size={13} color={colors.success} />
          <Text numberOfLines={1} style={styles.addedText}>{lastAdded}</Text>
        </View>
      ) : null}
      <LocalFoodSearchPager
        query={liveQuery}
        candidates={candidates}
        pending={searchPending}
        error={search.error}
        energyUnit={energyUnit}
        requestedQuantity={search.value?.requestedQuantity ?? null}
        globalUnits={globalUnits.value}
        disabled={disabled}
        emptyMessage={prompt?.message ?? 'No matches'}
        emptyAction={prompt ? (
          <Pressable
            accessibilityRole="link"
            onPress={() => router.push({ pathname: '/settings', params: { section: 'databases' } })}
            style={{ paddingVertical: 6 }}
          >
            <Text style={{ ...fontFace('semibold'), color: colors.accent, fontSize: 13 }}>{prompt.action} →</Text>
          </Pressable>
        ) : undefined}
        trailingIcon="plus"
        addLabel={food => `Add ${food.name}`}
        onAdd={(food, quantity) => {
          hapticLight();
          onAdd({ food, quantity });
          setLastAdded(food.name);
          setQuery('');
          inputRef.current?.focus();
        }}
      />
    </RevealPanel>
  );
}

export function RecipeEditor({
  value,
  onChange,
  originalIngredients,
  showName = true,
  allowAdd = true,
  disabled = false,
  scrollRef,
  scrollOffsetRef,
}: {
  value: RecipeDraft;
  onChange: (value: RecipeDraft) => void;
  originalIngredients?: readonly RecipeIngredient[] | undefined;
  showName?: boolean;
  allowAdd?: boolean;
  disabled?: boolean;
  scrollRef?: RefObject<ComponentRef<typeof ScrollView> | null>;
  scrollOffsetRef?: RefObject<number>;
}) {
  const { controller } = useAppRuntime();
  const energyUnit = usePreferences().value?.energyUnit ?? 'kcal';
  const [adding, setAdding] = useState(false);
  const [showCookingDetails, setShowCookingDetails] = useState(Boolean(value.cooked_weight_g || value.servings_count || value.notes || originalIngredients));
  const [viewMode, setViewMode] = useState<'serving' | 'total'>('serving');
  const searchAnchorRef = useRef<ComponentRef<typeof View> | null>(null);
  const getSearchAnchor = useCallback(() => searchAnchorRef.current, []);
  useScrollNodeIntoView(scrollRef, scrollOffsetRef, getSearchAnchor, allowAdd && adding ? 'recipe-ingredient-search' : null);

  const total: NutrientAggregate = controller.previewRecipeTotals(value.ingredients);
  const hasServings = value.servings_count !== null && value.servings_count > 0;
  const effectiveView = hasServings ? viewMode : 'total';
  const displayedNutrients = total.nutrients
    ? effectiveView === 'serving' && value.servings_count
      ? scaleNutrients(total.nutrients, 1 / value.servings_count)
      : total.nutrients
    : null;
  const density = formatEnergyDensity(total.nutrients?.kcal, value.cooked_weight_g, energyUnit);

  return (
    <View style={styles.editorRoot}>
      {showName ? (
        <TextInput
          accessibilityLabel="Meal name"
          placeholder="Meal name"
          placeholderTextColor={colors.muted}
          selectionColor={colors.accent}
          value={value.name}
          editable={!disabled}
          onChangeText={name => onChange({ ...value, name })}
          returnKeyType="done"
          style={styles.nameInput}
        />
      ) : null}

      <RecipeHero
        nutrients={displayedNutrients}
        energyUnit={energyUnit}
        basisToggle={
          hasServings
            ? {
                label: effectiveView === 'serving' ? 'Per serving' : 'Total',
                onPress: () => setViewMode(mode => (mode === 'serving' ? 'total' : 'serving')),
              }
            : undefined
        }
        rightTop={!hasServings ? 'Total' : undefined}
        rightSub={density}
      />

      <View>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showCookingDetails }}
          onPress={() => setShowCookingDetails(open => !open)}
          style={styles.valueButton}
        >
          <Text style={styles.label}>Cooking details</Text>
          <View style={showCookingDetails && styles.expandedChevron}>
            <DoopIcon name="chevronDown" size={16} color={colors.muted} />
          </View>
        </Pressable>
        {showCookingDetails && (
          <View style={styles.yieldBlock}>
            <RecYieldPills value={value} onChange={onChange} disabled={disabled} />
            <TextInput
              accessibilityLabel="Cooking notes"
              placeholder="Cooking notes"
              placeholderTextColor={colors.muted}
              value={value.notes ?? ''}
              editable={!disabled}
              onChangeText={notes => onChange({ ...value, notes })}
              multiline
              style={styles.notesInput}
            />
          </View>
        )}
      </View>

      <View style={styles.ingredientsSection}>
        <SectionRule
          label="Ingredients"
          meta={value.ingredients.length ? String(value.ingredients.length) : undefined}
        />

        {value.ingredients.map((ingredient, index) => {
          const original = originalIngredients?.[index]
            ?? originalIngredients?.find(
              item => item.food.id === ingredient.food.id && (item.food.source_pack_id ?? null) === (ingredient.food.source_pack_id ?? null),
            );
          return (
            <RecIngredientRow
              key={`${index}:${ingredient.food.source_pack_id ?? 'user'}:${ingredient.food.id}`}
              ingredient={ingredient}
              energyUnit={energyUnit}
              original={original}
              disabled={disabled}
              onChange={next => onChange({
                ...value,
                ingredients: value.ingredients.map((item, position) => (position === index ? next : item)),
              })}
              onRemove={allowAdd ? () => onChange({
                ...value,
                ingredients: value.ingredients.filter((_, position) => position !== index),
              }) : undefined}
            />
          );
        })}

        {allowAdd ? (
          <View ref={searchAnchorRef} collapsable={false} style={adding ? styles.searchAnchorOpen : styles.addWrap}>
            {adding ? (
              <IngredientSearch
                disabled={disabled}
                energyUnit={energyUnit}
                onClose={() => setAdding(false)}
                onAdd={ingredient => onChange({ ...value, ingredients: [...value.ingredients, ingredient] })}
              />
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Add ingredient"
                disabled={disabled}
                onPress={() => {
                  hapticSelection();
                  setAdding(true);
                }}
                style={({ pressed }) => [styles.addPill, pressed && styles.pressed]}
              >
                <DoopIcon name="plus" size={14} color={colors.accent} />
                <Text style={styles.addPillText}>Ingredient</Text>
              </Pressable>
            )}
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  editorRoot: { gap: spacing.s16 },
  expandedChevron: { transform: [{ rotate: '180deg' }] },
  nameInput: {
    ...fontFace('bold'),
    fontSize: 22,
    letterSpacing: -0.4,
    color: colors.ink,
    paddingVertical: spacing.s6,
    borderBottomWidth: 1,
    borderBottomColor: colors.hairline,
  },
  notesInput: { ...fontFace(), color: colors.ink, fontSize: 14, paddingVertical: spacing.s8, borderBottomWidth: 1, borderBottomColor: colors.hairline },
  yieldBlock: { gap: spacing.s8 },
  yieldPillsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.s8 },
  yieldPill: {
    minHeight: 38,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  yieldPillEmpty: {
    borderStyle: 'dashed',
    backgroundColor: 'transparent',
  },
  yieldPillActive: {
    borderStyle: 'solid',
    borderColor: colors.accent,
    backgroundColor: 'rgba(122,162,247,0.12)',
  },
  yieldPillText: { ...fontFace('semibold'), ...tabularNums, fontSize: 13, color: colors.ink },
  yieldPillTextEmpty: { color: colors.muted },
  yieldEditor: { paddingTop: spacing.s4 },
  ingredientsSection: { gap: spacing.s6 },
  addWrap: { paddingTop: spacing.s6 },
  addPill: {
    alignSelf: 'flex-start',
    minHeight: 38,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    borderRadius: radius.full,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.border,
  },
  addPillText: { ...fontFace('semibold'), fontSize: 13, color: colors.accent },
  searchAnchorOpen: { paddingTop: 6, paddingBottom: 160 },
  searchComposer: { gap: 6 },
  searchRow: { height: 52, flexDirection: 'row', alignItems: 'center', gap: 10 },
  closeCircle: { width: 40, height: 40, borderRadius: 20, borderWidth: 1, borderColor: colors.border, backgroundColor: 'rgba(192,202,245,0.10)', alignItems: 'center', justifyContent: 'center' },
  searchInput: { ...fontFace('semibold'), flex: 1, minWidth: 0, height: 44, borderWidth: 1, borderColor: colors.accent, borderRadius: radius.r12, backgroundColor: colors.dock, paddingHorizontal: 11, paddingVertical: 0, color: colors.ink, fontSize: 16, letterSpacing: -0.16 },
  clearBtn: { width: 36, height: 44, alignItems: 'center', justifyContent: 'center', marginLeft: -6 },
  addedPill: { minHeight: 28, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 2 },
  addedText: { ...fontFace('medium'), flex: 1, fontSize: 12, color: colors.muted },
  valueButton: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  label: { ...fontFace(), color: colors.muted, fontSize: 13 },
  pressed: { opacity: 0.7 },
});
