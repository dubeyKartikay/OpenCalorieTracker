import { useState } from 'react';
import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useAction, useAppRuntime } from '../../../app/AppRuntimeContext';
import type { AppPreferences } from '../../../app/controller';
import { hapticSelection, hapticSuccess } from '../../haptics';
import { colors, fontFace, tabularNums } from '../../tokens';
import { DoopIcon, mealDaypartGlyph } from '../DoopIcons';
import { ErrorMessage } from '../primitives';
import { moveListItem, nextMealSlotName, validateMealSections } from './settingsMath';
import { BarePill, ConsolePrimaryButton, DimLabel, FlatRow, Hairline, NudgeButton } from './shared';

export interface UnitsSectionProps {
  preferences: AppPreferences;
}

const LEAD_METRICS: readonly { id: AppPreferences['leadMetric']; label: string }[] = [
  { id: 'calories', label: 'Calories' },
  { id: 'protein', label: 'Protein' },
  { id: 'fiber', label: 'Fiber' },
  { id: 'water', label: 'Water' },
];

/** Units & Meals instrument: typographic unit flip-switches, lead metric, and daypart meal spine. */
export function UnitsSection({ preferences }: UnitsSectionProps) {
  const { controller } = useAppRuntime();
  const action = useAction();

  const resetGeneration = controller.getDataResetGeneration();
  const mealSectionsKey = preferences.mealSections.join('\u0000');
  const [lastResetGeneration, setLastResetGeneration] = useState(resetGeneration);
  const [hydratedMeals, setHydratedMeals] = useState<string[]>(() => [...preferences.mealSections]);
  const [meals, setMeals] = useState<string[]>(() => [...preferences.mealSections]);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  const hydratedKey = hydratedMeals.join('\u0000');
  // Compare draft against last hydrated values (not incoming preferences) so clean panes adopt restored preferences.
  const isDirty =
    meals.length !== hydratedMeals.length ||
    meals.some((meal, idx) => meal !== hydratedMeals[idx]);

  if (resetGeneration !== lastResetGeneration) {
    setLastResetGeneration(resetGeneration);
    setHydratedMeals([...preferences.mealSections]);
    setMeals([...preferences.mealSections]);
    setEditingIndex(null);
    setValidationError(null);
  } else if (mealSectionsKey !== hydratedKey && !isDirty) {
    setHydratedMeals([...preferences.mealSections]);
    setMeals([...preferences.mealSections]);
    setEditingIndex(null);
    setValidationError(null);
  }

  const flipWeightUnit = () => {
    const next = preferences.weightUnit === 'kg' ? 'lb' : 'kg';
    hapticSelection();
    void action.run(() => controller.updatePreferences({ weightUnit: next }));
  };

  const flipEnergyUnit = () => {
    const next = preferences.energyUnit === 'kcal' ? 'kJ' : 'kcal';
    hapticSelection();
    void action.run(() => controller.updatePreferences({ energyUnit: next }));
  };

  const handleSaveMeals = () => {
    const check = validateMealSections(meals);
    if (!check.ok) {
      setValidationError(check.error);
      return;
    }
    setValidationError(null);
    void action.run(async () => {
      await controller.updatePreferences({ mealSections: check.sections });
      setHydratedMeals(check.sections);
      setMeals(check.sections);
      setEditingIndex(null);
      hapticSuccess();
    });
  };

  const handleCancelMeals = () => {
    hapticSelection();
    setHydratedMeals([...preferences.mealSections]);
    setMeals([...preferences.mealSections]);
    setEditingIndex(null);
    setValidationError(null);
  };

  const handleAddSlot = () => {
    const name = nextMealSlotName(meals);
    setMeals(prev => {
      const next = [...prev, name];
      setEditingIndex(next.length - 1);
      return next;
    });
    setValidationError(null);
  };

  const handleMove = (index: number, direction: -1 | 1) => {
    setMeals(prev => moveListItem(prev, index, direction));
    if (editingIndex === index) setEditingIndex(index + direction);
    else if (editingIndex === index + direction) setEditingIndex(index);
    setValidationError(null);
  };

  const handleRemove = (index: number) => {
    if (meals.length <= 1) return;
    setMeals(prev => prev.filter((_, idx) => idx !== index));
    if (editingIndex === index) setEditingIndex(null);
    else if (editingIndex != null && editingIndex > index) setEditingIndex(editingIndex - 1);
    setValidationError(null);
  };

  return (
    <View>
      {/* Oversized Typographic Unit Flip-Switches */}
      <View style={styles.unitsGrid}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Weight unit ${preferences.weightUnit}. Tap to switch to ${preferences.weightUnit === 'kg' ? 'lb' : 'kg'}`}
          disabled={action.busy}
          onPress={flipWeightUnit}
          style={({ pressed }) => [styles.unitSwitch, pressed && styles.pressed]}
        >
          <View style={styles.unitWordRow}>
            <Text style={[styles.unitWord, preferences.weightUnit === 'kg' ? styles.unitOn : styles.unitOff]}>
              KG
            </Text>
            <Text style={styles.unitSlash}> / </Text>
            <Text style={[styles.unitWord, preferences.weightUnit === 'lb' ? styles.unitOn : styles.unitOff]}>
              LB
            </Text>
          </View>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Energy unit ${preferences.energyUnit}. Tap to switch to ${preferences.energyUnit === 'kcal' ? 'kJ' : 'kcal'}`}
          disabled={action.busy}
          onPress={flipEnergyUnit}
          style={({ pressed }) => [styles.unitSwitch, pressed && styles.pressed]}
        >
          <View style={styles.unitWordRow}>
            <Text style={[styles.unitWord, preferences.energyUnit === 'kcal' ? styles.unitOn : styles.unitOff]}>
              KCAL
            </Text>
            <Text style={styles.unitSlash}> / </Text>
            <Text style={[styles.unitWord, preferences.energyUnit === 'kJ' ? styles.unitOn : styles.unitOff]}>
              KJ
            </Text>
          </View>
        </Pressable>
      </View>

      <Hairline marginVertical={16} />

      {/* Lead Metric */}
      <DimLabel style={styles.sectionGap}>LEAD METRIC</DimLabel>
      <View style={styles.leadRow} accessibilityRole="radiogroup" accessibilityLabel="Dashboard lead metric">
        {LEAD_METRICS.map(item => (
          <BarePill
            key={item.id}
            label={item.label}
            flex
            filled
            selected={preferences.leadMetric === item.id}
            accessibilityRole="radio"
            disabled={action.busy}
            onPress={() => void action.run(() => controller.updatePreferences({ leadMetric: item.id }))}
          />
        ))}
      </View>

      <Hairline marginVertical={16} />

      {/* Daypart Meal Spine */}
      <View style={styles.spineHeader}>
        <DimLabel>MEALS</DimLabel>
        <NudgeButton
          icon="plus"
          color={colors.accent}
          accessibilityLabel="Add meal slot"
          disabled={action.busy}
          onPress={handleAddSlot}
        />
      </View>

      <View style={styles.spineList}>
        {meals.map((meal, index) => {
          const isLast = index === meals.length - 1;
          const isEditing = editingIndex === index;
          return (
            <View key={`slot-${index}`} style={styles.spineRow}>
              {!isLast ? <View style={styles.spineConnector} /> : null}
              <View style={styles.spineLeft}>
                <View style={styles.well}>
                  <DoopIcon name={mealDaypartGlyph(meal)} size={18} color={colors.ink} />
                </View>
                {isEditing ? (
                  <TextInput
                    accessibilityLabel={`Meal ${index + 1} name`}
                    value={meal}
                    autoFocus
                    returnKeyType="done"
                    placeholder="Meal name"
                    placeholderTextColor={colors.muted}
                    onChangeText={value => {
                      setMeals(prev => prev.map((item, pos) => (pos === index ? value : item)));
                      setValidationError(null);
                    }}
                    onSubmitEditing={() => setEditingIndex(null)}
                    onBlur={() => setEditingIndex(null)}
                    style={styles.mealInput}
                  />
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Rename ${meal || `Meal ${index + 1}`}`}
                    disabled={action.busy}
                    onPress={() => {
                      hapticSelection();
                      setEditingIndex(index);
                    }}
                    style={styles.mealNameBtn}
                  >
                    <Text numberOfLines={1} style={styles.mealName}>
                      {meal || 'Untitled slot'}
                    </Text>
                  </Pressable>
                )}
              </View>

              <View style={styles.spineActions}>
                <NudgeButton
                  icon="arrowUp"
                  accessibilityLabel={`Move ${meal} up`}
                  disabled={action.busy || index === 0}
                  onPress={() => handleMove(index, -1)}
                />
                <NudgeButton
                  icon="arrowDown"
                  accessibilityLabel={`Move ${meal} down`}
                  disabled={action.busy || isLast}
                  onPress={() => handleMove(index, 1)}
                />
                <NudgeButton
                  icon="trash"
                  color={colors.muted}
                  accessibilityLabel={`Remove ${meal}`}
                  disabled={action.busy || meals.length <= 1}
                  onPress={() => handleRemove(index)}
                />
              </View>
            </View>
          );
        })}
      </View>

      {isDirty ? (
        <View style={styles.dirtyActions}>
          <View style={{ flex: 1 }}>
            <ConsolePrimaryButton
              label="Save"
              disabled={action.busy}
              onPress={handleSaveMeals}
            />
          </View>
          <BarePill
            label="Cancel"
            disabled={action.busy}
            onPress={handleCancelMeals}
            style={styles.cancelPill}
          />
        </View>
      ) : null}

      <ErrorMessage message={validationError ?? action.error} />

      <Hairline marginVertical={16} />

      {/* Quiet Bottom Links */}
      <Pressable
        accessibilityRole="button"
        onPress={() => router.push({ pathname: '/(tabs)/library', params: { filter: 'Meals' } })}
        style={({ pressed }) => [pressed && styles.pressed]}
      >
        <FlatRow>
          <Text style={styles.quietLink}>Meals &amp; batches</Text>
          <DoopIcon name="chevronRight" size={15} color={colors.muted} />
        </FlatRow>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        onPress={() => router.push('/onboarding')}
        style={({ pressed }) => [pressed && styles.pressed]}
      >
        <FlatRow last>
          <Text style={styles.quietLink}>Run onboarding</Text>
          <DoopIcon name="chevronRight" size={15} color={colors.muted} />
        </FlatRow>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  sectionGap: {
    marginBottom: 10,
  },
  unitsGrid: {
    flexDirection: 'row',
    gap: 16,
  },
  unitSwitch: {
    flex: 1,
    paddingVertical: 4,
    gap: 2,
  },
  unitWordRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
  },
  unitWord: {
    ...fontFace('extrabold'),
    ...tabularNums,
    fontSize: 28,
    letterSpacing: -0.6,
  },
  unitOn: {
    color: colors.ink,
  },
  unitOff: {
    color: colors.muted,
    opacity: 0.38,
  },
  unitSlash: {
    ...fontFace('medium'),
    fontSize: 26,
    color: colors.border,
  },
  leadRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  spineHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 8,
  },
  spineList: {
    position: 'relative',
  },
  spineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingVertical: 10,
    position: 'relative',
  },
  spineConnector: {
    position: 'absolute',
    left: 18,
    top: 48,
    bottom: -10,
    width: 2,
    backgroundColor: colors.hairline,
  },
  spineLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
    minWidth: 0,
  },
  well: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: colors.well,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  mealNameBtn: {
    flex: 1,
    minHeight: 40,
    justifyContent: 'center',
  },
  mealName: {
    ...fontFace('bold'),
    fontSize: 15.5,
    color: colors.ink,
  },
  mealInput: {
    ...fontFace('bold'),
    flex: 1,
    minWidth: 0,
    fontSize: 15.5,
    color: colors.ink,
    height: 40,
    paddingVertical: 0,
    borderBottomWidth: 1.5,
    borderBottomColor: colors.accent,
  },
  spineActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  dirtyActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 14,
  },
  cancelPill: {
    minHeight: 50,
    paddingHorizontal: 18,
  },
  quietLink: {
    ...fontFace('semibold'),
    fontSize: 15,
    color: colors.muted,
  },
  pressed: {
    opacity: 0.72,
  },
});
