import { useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { availableUnits } from '../../../app/controller';
import { calculateNutrition, type NutrientProfile, type RecipeIngredient } from '../../../domain';
import { foodBrand } from '../../foodLabels';
import { macroShare } from '../../format';
import { hapticLight, hapticSelection, hapticWarning } from '../../haptics';
import { colors, fontFace, macroColors, radius, spacing, tabularNums } from '../../tokens';
import { DoopIcon, inferFoodGlyph, type FoodGlyph } from '../DoopIcons';
import { formatQuantityLabel } from '../customUnitMath';
import Animated, { FadeInDown, useReducedMotion } from 'react-native-reanimated';
import { NumericEditor } from '../doop/InlineKeypad';
import { RevealPanel } from '../doop/Motion';
import { MacroProportionBar } from '../doop/PortionAndMacro';
import { energyValue, number } from '../primitives';
import { formatIngredientDelta } from './recipeViewMath';

/** Meal nutrition summary used by the diary draft, meal editor, and batch detail. */
export function RecipeHero({
  nutrients,
  energyUnit,
  rightTop,
  rightSub,
  basisToggle,
  compact = false,
  rollEnergy = false,
  estimated = false,
}: {
  nutrients: NutrientProfile | null | undefined;
  energyUnit: 'kcal' | 'kJ';
  rightTop?: string | null | undefined;
  rightSub?: string | null | undefined;
  basisToggle?: { label: string; onPress: () => void } | undefined;
  compact?: boolean;
  rollEnergy?: boolean;
  estimated?: boolean;
}) {
  const reduced = useReducedMotion();
  const shares = macroShare(nutrients?.protein_g ?? 0, nutrients?.carbs_g ?? 0, nutrients?.fat_g ?? 0);
  const energy = number(energyValue(nutrients?.kcal, energyUnit));
  return (
    <View style={styles.hero}>
      <View style={styles.heroTop}>
        <View
          accessible={compact ? true : undefined}
          accessibilityLabel={compact ? `${estimated ? 'About ' : ''}${energy} ${energyUnit}` : undefined}
          accessibilityLiveRegion={compact ? 'polite' : undefined}
          style={styles.heroEnergyRow}
        >
          {rollEnergy && !reduced ? (
            <View style={styles.digits}>
              {estimated && <Text style={[styles.heroEnergyValue, styles.approximate]}>~</Text>}
              {Array.from(energy, (digit, i) => (
                <Animated.Text key={`${energy.length - i}:${digit}`}
                  entering={FadeInDown.delay(i * 45).duration(220)}
                  style={[styles.heroEnergyValue, compact && styles.compactEnergyValue]}>
                  {digit}
                </Animated.Text>
              ))}
            </View>
          ) : (
            <Text style={[styles.heroEnergyValue, compact && styles.compactEnergyValue]}>
              {estimated && <Text style={styles.approximate}>~</Text>}{energy}
            </Text>
          )}
          <Text style={styles.heroEnergyUnit}>{energyUnit}</Text>
        </View>
        <View style={styles.heroRight}>
          {basisToggle ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Switch summary view, currently ${basisToggle.label}`}
              onPress={() => {
                hapticSelection();
                basisToggle.onPress();
              }}
              style={({ pressed }) => [styles.basisPill, pressed && styles.pressed]}
            >
              <Text style={styles.basisPillText}>{basisToggle.label}</Text>
            </Pressable>
          ) : rightTop ? (
            <Text style={styles.heroRightMain}>{rightTop}</Text>
          ) : null}
          {rightSub ? <Text style={styles.heroRightSub}>{rightSub}</Text> : null}
        </View>
      </View>

      <MacroProportionBar
        proteinG={nutrients?.protein_g ?? 0}
        carbsG={nutrients?.carbs_g ?? 0}
        fatG={nutrients?.fat_g ?? 0}
        height={compact ? 4 : 6}
        gap={2}
        style={styles.heroBar}
      />

      {!compact && <View style={styles.heroRule} />}

      <View style={compact ? styles.compactMacros : styles.macroCols}>
        {([
          ['Protein', nutrients?.protein_g, shares.protein, macroColors.protein],
          ['Carbs', nutrients?.carbs_g, shares.carbs, macroColors.carbs],
          ['Fat', nutrients?.fat_g, shares.fat, macroColors.fat],
        ] as const).map(([label, grams, pct, dotColor]) => (
          compact ? (
            <View key={label} style={styles.compactMacro}>
              <View style={[styles.macroDot, { backgroundColor: dotColor }]} />
              <Text style={styles.macroColLabel}>
                <Text style={styles.compactMacroValue}>{grams == null ? '—' : `${number(grams, 1)}g`}</Text> {label.toLowerCase()}
              </Text>
            </View>
          ) : <View key={label} style={styles.macroCol}>
            <View style={styles.macroColHead}>
              <View style={[styles.macroDot, { backgroundColor: dotColor }]} />
              <Text style={styles.macroColLabel}>{label}</Text>
            </View>
            <Text style={styles.macroColVal}>
              {number(grams, 1)} g
              {pct > 0 ? <Text style={styles.macroColPct}> · {pct}%</Text> : null}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

/** Spacious mobile-first ingredient row with food glyph, tappable quantity pill, and inline keypad. */
export function RecIngredientRow({
  ingredient,
  energyUnit,
  original,
  onChange,
  onRemove,
  disabled = false,
  review,
}: {
  ingredient: RecipeIngredient;
  energyUnit: 'kcal' | 'kJ';
  original?: RecipeIngredient | undefined;
  onChange?: ((ingredient: RecipeIngredient) => void) | undefined;
  onRemove?: (() => void) | undefined;
  disabled?: boolean;
  review?: {
    kcal: number;
    estimated: boolean;
    estimatedPortion: boolean;
    quickEdit?: boolean | undefined;
    glyph?: FoodGlyph | undefined;
    details?: ReactNode;
  } | undefined;
}) {
  const [editing, setEditing] = useState(false);
  const { amount: appliedAmount, unit: appliedUnit } = ingredient.quantity;
  const appliedInput = { appliedAmount, appliedUnit, amount: String(appliedAmount), unit: appliedUnit };
  const [input, setInput] = useState(appliedInput);
  // Clarification answers and portion presets can update an open editor.
  if (input.appliedAmount !== appliedAmount || input.appliedUnit !== appliedUnit) {
    setInput(appliedInput);
  }
  const { amount, unit } = input;
  const kcal = review?.kcal ?? (() => {
    try { return calculateNutrition(ingredient.food, ingredient.quantity).kcal; }
    catch { return null; }
  })();
  const valid = amount.trim() !== '' && Number.isFinite(Number(amount)) && Number(amount) > 0;
  const delta = formatIngredientDelta(ingredient, original);
  const canEdit = Boolean(onChange);
  const canOpen = Boolean(onChange || review?.details);
  const brand = foodBrand(ingredient.food);
  const portion = formatQuantityLabel(ingredient.quantity);
  const quick = review?.quickEdit && onChange && !editing;
  const step = /^(g|ml)$/i.test(appliedUnit) ? 10 : 1;
  const energy = number(energyValue(kcal, energyUnit));

  const toggleEdit = () => {
    if (!canOpen || disabled) return;
    hapticSelection();
    if (!editing) setInput(appliedInput);
    setEditing(current => !current);
  };

  return (
    <View style={styles.ingredient}>
      <View style={styles.line}>
        <Pressable
          accessibilityRole={canOpen ? 'button' : 'text'}
          accessibilityLabel={`${ingredient.food.name}, ${brand ? brand + ', ' : ''}${review?.estimatedPortion ? 'about ' : ''}${portion}, ${review?.estimated ? 'about ' : ''}${energy} ${energyUnit}`}
          accessibilityState={canOpen ? { expanded: editing, disabled } : undefined}
          disabled={!canOpen || disabled}
          onPress={toggleEdit}
          style={({ pressed }) => [styles.ingredientLine, styles.stretch, pressed && styles.pressed]}
        >
          {!quick && <View style={styles.ingredientGlyph}>
            <DoopIcon name={review?.glyph ?? inferFoodGlyph(ingredient.food.name, 'food')} size={17} color={colors.muted} />
          </View>}
          <View style={styles.ingredientMain}>
            <Text numberOfLines={1} style={styles.ingredientName}>{ingredient.food.name}</Text>
            {brand && <Text style={styles.ingredientBrand}>{brand}</Text>}
            {quick && <Text style={styles.ingredientBrand}>{review.estimated ? '~' : ''}{energy} {energyUnit}</Text>}
            {delta ? <Text style={styles.deltaText}>{delta}</Text> : null}
          </View>
          <View style={[styles.qtyPill, editing && styles.qtyPillActive, delta && styles.qtyPillChanged]}>
            <Text style={[styles.qtyPillText, (editing || delta) && styles.qtyPillTextAccent]}>
              {review?.estimatedPortion ? '~' : ''}{portion}
            </Text>
          </View>
          {!quick && <Text style={styles.ingredientKcal}>{review?.estimated ? '~' : ''}{energy}</Text>}
        </Pressable>
        {quick && [-step, step].map(change => {
          const next = Math.round((appliedAmount + change) * 100) / 100;
          const inactive = disabled || next <= 0;
          return (
            <Pressable key={change} accessibilityRole="button" style={styles.step}
              accessibilityLabel={(change < 0 ? 'Decrease ' : 'Increase ') + ingredient.food.name}
              disabled={inactive}
              onPress={() => {
                hapticSelection();
                onChange({ ...ingredient, quantity: { amount: next, unit: appliedUnit } });
              }}>
              <DoopIcon name={change < 0 ? 'minus' : 'plus'} size={16} color={inactive ? colors.border : colors.accent} />
            </Pressable>
          );
        })}
      </View>

      {editing && canOpen ? (
        <RevealPanel visible direction="down" style={styles.ingredientEditor}>
          {review?.details}
          {canEdit && <NumericEditor
            value={amount}
            onChange={nextAmount => setInput(current => ({ ...current, amount: nextAmount }))}
            units={[...new Set([...availableUnits(ingredient.food), appliedUnit])]}
            selectedUnit={unit}
            onSelectUnit={nextUnit => setInput(current => ({ ...current, unit: nextUnit }))}
            maxDecimals={2}
            allowEmpty
            confirmDisabled={!valid || disabled}
            confirmLabel="Apply amount"
            cancelLabel="Cancel"
            onConfirm={() => {
              if (!valid || disabled) return;
              hapticLight();
              onChange?.({ ...ingredient, quantity: { amount: Number(amount), unit } });
              setEditing(false);
            }}
            onCancel={() => setEditing(false)}
          />}
          {onRemove ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Remove ${ingredient.food.name}`}
              disabled={disabled}
              onPress={() => {
                hapticWarning();
                setEditing(false);
                onRemove();
              }}
              style={({ pressed }) => [styles.removeRow, pressed && styles.pressed]}
            >
              <DoopIcon name="trash" size={14} color={colors.danger} />
              <Text style={styles.removeText}>Remove</Text>
            </Pressable>
          ) : null}
        </RevealPanel>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  hero: { paddingTop: spacing.s2, paddingBottom: spacing.s2 },
  heroTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.s12 },
  digits: { flexDirection: 'row', alignItems: 'baseline', overflow: 'hidden' },
  heroEnergyRow: { flexDirection: 'row', alignItems: 'baseline', gap: 6 },
  heroEnergyValue: { ...fontFace('bold'), ...tabularNums, fontSize: 36, lineHeight: 40, color: colors.ink, letterSpacing: -0.6 },
  compactEnergyValue: { fontSize: 30, lineHeight: 34 },
  approximate: { ...fontFace('semibold'), color: colors.accent, fontSize: 20 },
  heroEnergyUnit: { ...fontFace('semibold'), fontSize: 15, color: colors.muted },
  heroRight: { alignItems: 'flex-end', gap: 4, flexShrink: 1 },
  heroRightMain: { ...fontFace('semibold'), fontSize: 14, color: colors.ink },
  heroRightSub: { ...fontFace('medium'), ...tabularNums, fontSize: 12, color: colors.muted },
  basisPill: {
    minHeight: 30,
    maxWidth: '48%',
    paddingHorizontal: 10,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: 'rgba(122,162,247,0.42)',
    backgroundColor: 'rgba(122,162,247,0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  basisPillText: { ...fontFace('semibold'), fontSize: 12, color: colors.accent },
  heroBar: { marginTop: spacing.s12 },
  heroRule: { height: 1, backgroundColor: colors.hairline, marginTop: spacing.s16, marginBottom: spacing.s10 },
  macroCols: { flexDirection: 'row', gap: spacing.s12 },
  compactMacros: { flexDirection: 'row', flexWrap: 'wrap', columnGap: spacing.s12, rowGap: spacing.s4, paddingTop: spacing.s6 },
  compactMacro: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  compactMacroValue: { ...fontFace('bold'), ...tabularNums, color: colors.ink },
  macroCol: { flex: 1, gap: 4 },
  macroColHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  macroDot: { width: 7, height: 7, borderRadius: 3.5 },
  macroColLabel: { ...fontFace('medium'), fontSize: 12, color: colors.muted },
  macroColVal: { ...fontFace('semibold'), ...tabularNums, fontSize: 15, color: colors.ink },
  macroColPct: { ...fontFace('medium'), fontSize: 12, color: colors.muted },
  line: { flexDirection: 'row', alignItems: 'center' },
  stretch: { flex: 1, minWidth: 0 },
  step: { width: 40, height: 44, alignItems: 'center', justifyContent: 'center' },
  ingredient: { borderBottomWidth: 1, borderBottomColor: colors.hairline },
  ingredientLine: { minHeight: 54, flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 },
  ingredientGlyph: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.hairline,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ingredientMain: { flex: 1, minWidth: 0, gap: 1 },
  ingredientBrand: { ...fontFace('medium'), fontSize: 11, color: colors.muted },
  ingredientName: { ...fontFace('semibold'), color: colors.ink, fontSize: 14 },
  deltaText: { ...fontFace('semibold'), ...tabularNums, fontSize: 11, color: colors.accent },
  qtyPill: {
    minHeight: 30,
    maxWidth: '48%',
    paddingHorizontal: 10,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  qtyPillActive: {
    borderColor: colors.accent,
    backgroundColor: 'rgba(122,162,247,0.14)',
  },
  qtyPillChanged: {
    borderColor: 'rgba(122,162,247,0.45)',
    backgroundColor: 'rgba(122,162,247,0.10)',
  },
  qtyPillText: { ...fontFace('semibold'), ...tabularNums, fontSize: 12, color: colors.ink },
  qtyPillTextAccent: { color: colors.accent },
  ingredientKcal: { ...fontFace('bold'), ...tabularNums, minWidth: 38, textAlign: 'right', color: colors.ink, fontSize: 14 },
  ingredientEditor: { paddingBottom: spacing.s10, gap: spacing.s6 },
  removeRow: {
    alignSelf: 'flex-start',
    minHeight: 36,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 8,
  },
  removeText: { ...fontFace('semibold'), fontSize: 13, color: colors.danger },
  pressed: { opacity: 0.7 },
});
