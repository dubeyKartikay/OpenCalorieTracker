import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useAction, useAppRuntime } from '../../../app/AppRuntimeContext';
import { localDate, type AppPreferences } from '../../../app/controller';
import type { GoalPeriod, MacroPresetId, TargetEstimate } from '../../../domain';
import { hapticSelection, hapticSuccess } from '../../haptics';
import { colors, fontFace, fontSize, macroColors, tabularNums } from '../../tokens';
import { MacroProportionBar, NumericEditor } from '../doop';
import { DottedValue, energy, energyValue, ErrorMessage, number, toCanonicalKcal } from '../primitives';
import { CalorieTickRuler } from './CalorieTickRuler';
import {
  computeGuidedBounds,
  computeMacroBreakdown,
  computeMacroPresetGrams,
  computeMifflinMaintenance,
  deriveGoalModeFromTarget,
  describeManualPolicyNotice,
  formatDeltaPace,
  KCAL_PER_KG,
  KG_TO_LB,
  MACRO_PRESETS,
  nudgeMacroGrams,
  RULER_FLOOR_KCAL,
} from './settingsMath';
import { BarePill, ConsolePrimaryButton, DimLabel, FlatRow, Hairline, HardwareSwitch, NudgeButton } from './shared';

export interface TargetsSectionProps {
  goal: GoalPeriod | null;
  preferences: AppPreferences;
  onRulerDragStateChange?: ((dragging: boolean) => void) | undefined;
}

type GoalFieldKey = 'target_kcal' | 'protein_g' | 'carbs_g' | 'fat_g' | 'fiber_g';
type BioFieldKey = 'age' | 'height' | 'weight';
type EditFieldKey = GoalFieldKey | BioFieldKey;
type EquationCoefficient = 5 | -161 | -78;

const MANUAL_MODES: readonly { id: Exclude<GoalPeriod['mode'], 'observe'>; label: string }[] = [
  { id: 'lose', label: 'Lose' },
  { id: 'maintain', label: 'Maintain' },
  { id: 'gain', label: 'Gain' },
];

const GENDER_OPTIONS: readonly { coefficient: EquationCoefficient; label: string }[] = [
  { coefficient: 5, label: 'Male' },
  { coefficient: -161, label: 'Female' },
  { coefficient: -78, label: 'Non-gendered' },
];

const ACTIVITY_LEVELS: readonly { factor: number; label: string }[] = [
  { factor: 1.2, label: 'Low' },
  { factor: 1.375, label: 'Light' },
  { factor: 1.55, label: 'Mod' },
  { factor: 1.725, label: 'High' },
];

function parseNonNegative(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const val = Number(trimmed);
  return Number.isFinite(val) && val >= 0 ? val : null;
}

function parsePositiveStrict(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const val = Number(trimmed);
  return Number.isFinite(val) && val > 0 ? val : null;
}

function macroPresetFields(kcal: number, presetId: MacroPresetId) {
  const { proteinG, carbsG, fatG, fiberG } = computeMacroPresetGrams(kcal, presetId);
  return {
    protein_g: String(proteinG),
    carbs_g: String(carbsG),
    fat_g: String(fatG),
    fiber_g: String(fiberG),
  };
}

/** Targets instrument: unified goal & calorie slider, macro split, and Mifflin–St Jeor TDEE pin. */
export function TargetsSection({
  goal,
  preferences,
  onRulerDragStateChange,
}: TargetsSectionProps) {
  const { controller } = useAppRuntime();
  const action = useAction();

  const goalSignature = goal
    ? [
        goal.id,
        goal.effective_from_date,
        goal.mode,
        goal.target_kcal ?? '',
        goal.protein_g ?? '',
        goal.carbs_g ?? '',
        goal.fat_g ?? '',
        goal.fiber_g ?? '',
        goal.macro_preset_id ?? '',
      ].join('|')
    : '';
  const resetGeneration = controller.getDataResetGeneration();

  const [lastGoalSignature, setLastGoalSignature] = useState(goalSignature);
  const [lastResetGeneration, setLastResetGeneration] = useState(resetGeneration);
  const [mode, setMode] = useState<GoalPeriod['mode']>(goal?.mode ?? 'observe');
  const [lastActiveMode, setLastActiveMode] = useState<Exclude<GoalPeriod['mode'], 'observe'>>(
    goal && goal.mode !== 'observe' ? goal.mode : 'maintain',
  );
  const [fields, setFields] = useState<Record<GoalFieldKey, string>>({
    target_kcal: goal?.target_kcal?.toString() ?? '',
    protein_g: goal?.protein_g?.toString() ?? '',
    carbs_g: goal?.carbs_g?.toString() ?? '',
    fat_g: goal?.fat_g?.toString() ?? '',
    fiber_g: goal?.fiber_g?.toString() ?? '',
  });
  const [selectedMacroPreset, setSelectedMacroPreset] = useState<MacroPresetId | null>(goal?.macro_preset_id ?? null);
  const [showMacroAdjust, setShowMacroAdjust] = useState(false);
  const [editing, setEditing] = useState<EditFieldKey | null>(null);
  const [entry, setEntry] = useState('');
  const [entryUnit, setEntryUnit] = useState<'kcal' | 'kJ' | 'kg' | 'lb' | 'g' | 'yrs' | 'cm' | null>(null);
  const [dirty, setDirty] = useState(false);

  const hydrateFromGoal = () => {
    const nextMode = goal?.mode ?? 'observe';
    setMode(nextMode);
    if (nextMode !== 'observe') setLastActiveMode(nextMode);
    setFields({
      target_kcal: goal?.target_kcal?.toString() ?? '',
      protein_g: goal?.protein_g?.toString() ?? '',
      carbs_g: goal?.carbs_g?.toString() ?? '',
      fat_g: goal?.fat_g?.toString() ?? '',
      fiber_g: goal?.fiber_g?.toString() ?? '',
    });
    setSelectedMacroPreset(goal?.macro_preset_id ?? null);
    setShowMacroAdjust(false);
    setDirty(false);
  };

  if (resetGeneration !== lastResetGeneration) {
    setLastResetGeneration(resetGeneration);
    setLastGoalSignature(goalSignature);
    setEditing(null);
    setEntry('');
    setEntryUnit(null);
    hydrateFromGoal();
  } else if (goalSignature !== lastGoalSignature) {
    setLastGoalSignature(goalSignature);
    if (!dirty) {
      hydrateFromGoal();
    }
  }

  // Convert an open numeric draft if the user switches energy or weight units in the Units tab.
  if (editing === 'target_kcal' && entryUnit && entryUnit !== preferences.energyUnit && (entryUnit === 'kcal' || entryUnit === 'kJ')) {
    const trimmed = entry.trim();
    if (trimmed && trimmed !== '.') {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        const canonicalKcal = toCanonicalKcal(parsed, entryUnit);
        const converted = energyValue(canonicalKcal, preferences.energyUnit);
        setEntry(converted == null ? '' : String(Math.round(converted)));
      }
    }
    setEntryUnit(preferences.energyUnit);
  } else if (editing === 'weight' && entryUnit && entryUnit !== preferences.weightUnit && (entryUnit === 'kg' || entryUnit === 'lb')) {
    const trimmed = entry.trim();
    if (trimmed && trimmed !== '.') {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        const canonicalKg = entryUnit === 'lb' ? parsed / KG_TO_LB : parsed;
        const converted = preferences.weightUnit === 'lb' ? canonicalKg * KG_TO_LB : canonicalKg;
        setEntry(String(Math.round(converted * 10) / 10));
      }
    }
    setEntryUnit(preferences.weightUnit);
  }

  // Mifflin–St Jeor TDEE pin inputs (weight stored canonically in kg so kg/lb switches preserve drafts)
  const [adult, setAdult] = useState(preferences.ageConfirmed18Plus);
  const [coefficient, setCoefficient] = useState<EquationCoefficient | null>(null);
  const [bio, setBio] = useState<{
    age: number | null;
    height: number | null;
    weightKg: number | null;
    activity: number;
  }>({
    age: null,
    height: null,
    weightKg: null,
    activity: 1.55,
  });

  // Compute maintenance TDEE & documented policy bounds (1,500 kcal floor + 1% body weight/wk cap)
  const estimate = useMemo<{ value: TargetEstimate | null; error: string | null }>(() => {
    if (!adult || coefficient === null || bio.age === null || bio.height === null || bio.weightKg === null) {
      return { value: null, error: null };
    }
    try {
      return {
        value: controller.estimateTargetPreview({
          adultConfirmed: true,
          ageYears: bio.age,
          heightCm: bio.height,
          weightKg: bio.weightKg,
          equationCoefficient: coefficient,
          activityFactor: bio.activity,
          activityAssumption: 'User selected activity multiplier',
          mode: 'maintain',
          weeklyRateKg: 0,
        }),
        error: null,
      };
    } catch (err) {
      return { value: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [adult, bio, coefficient, controller]);

  // Compute raw unrounded maintenance & policy independently so floor/cap conflicts keep ruler protections active.
  const rawMaintenance = useMemo(
    () =>
      adult
        ? computeMifflinMaintenance(bio.weightKg, bio.height, bio.age, coefficient, bio.activity)
        : null,
    [adult, bio.activity, bio.age, bio.height, bio.weightKg, coefficient],
  );

  const activePolicy = useMemo(() => {
    if (estimate.value) return estimate.value.breakdown.policy;
    if (!rawMaintenance || bio.weightKg == null) return null;
    return {
      minimumKcal: RULER_FLOOR_KCAL,
      maxWeeklyRateKg: bio.weightKg * 0.01,
      kcalPerKg: KCAL_PER_KG,
    };
  }, [bio.weightKg, estimate.value, rawMaintenance]);

  const targetKcalNum = parsePositiveStrict(fields.target_kcal);
  const proteinNum = parseNonNegative(fields.protein_g);
  const carbsNum = parseNonNegative(fields.carbs_g);
  const fatNum = parseNonNegative(fields.fat_g);
  const fiberNum = parseNonNegative(fields.fiber_g);
  const hasAnyMacro =
    fields.protein_g.trim() !== '' ||
    fields.carbs_g.trim() !== '' ||
    fields.fat_g.trim() !== '' ||
    fields.fiber_g.trim() !== '';

  const unroundedMaintenanceKcal = estimate.value?.maintenanceKcal ?? rawMaintenance?.maintenanceKcal ?? null;
  const tdeeKcal = unroundedMaintenanceKcal != null ? Math.round(unroundedMaintenanceKcal) : null;
  const guidedBoundsResult = useMemo(
    () => computeGuidedBounds(unroundedMaintenanceKcal, activePolicy),
    [activePolicy, unroundedMaintenanceKcal],
  );
  const guidedBounds = guidedBoundsResult?.status === 'ok' ? guidedBoundsResult : null;
  const guidedInfeasible = guidedBoundsResult?.status === 'infeasible';
  const guidedUseKcal =
    guidedBounds && estimate.value?.targetKcal != null ? Math.round(estimate.value.targetKcal) : null;

  const isObserve = mode === 'observe';
  const targetTogglePending = dirty && isObserve !== ((goal?.mode ?? 'observe') === 'observe');
  const effectiveMode = deriveGoalModeFromTarget(targetKcalNum, tdeeKcal, mode, isObserve);
  const anchorKcal = guidedUseKcal ?? tdeeKcal ?? 2000;

  const pace = formatDeltaPace(targetKcalNum, tdeeKcal, effectiveMode, preferences.energyUnit);

  const manualNotice = isObserve
    ? null
    : describeManualPolicyNotice(targetKcalNum, unroundedMaintenanceKcal, activePolicy);

  const macros = computeMacroBreakdown(proteinNum, carbsNum, fatNum);

  const displayBioWeight =
    bio.weightKg == null
      ? null
      : preferences.weightUnit === 'lb'
        ? bio.weightKg * KG_TO_LB
        : bio.weightKg;

  const updateCalorieTarget = (nextValue: string) => {
    const nextKcal = parsePositiveStrict(nextValue);
    const nextMacros =
      nextKcal != null && selectedMacroPreset != null ? macroPresetFields(nextKcal, selectedMacroPreset) : {};
    setFields(prev => ({ ...prev, ...nextMacros, target_kcal: nextValue }));
    const nextMode = deriveGoalModeFromTarget(nextKcal, tdeeKcal, lastActiveMode);
    setMode(nextMode);
    if (nextMode !== 'observe') setLastActiveMode(nextMode);
    setDirty(true);
  };

  const openEditor = (key: EditFieldKey) => {
    if (editing === key) {
      setEditing(null);
      setEntryUnit(null);
      return;
    }
    setEditing(key);
    if (key === 'age' || key === 'height') {
      const current = bio[key];
      setEntry(current == null ? '' : String(Math.round(current * 10) / 10));
      setEntryUnit(key === 'age' ? 'yrs' : 'cm');
      return;
    }
    if (key === 'weight') {
      setEntry(displayBioWeight == null ? '' : String(Math.round(displayBioWeight * 10) / 10));
      setEntryUnit(preferences.weightUnit);
      return;
    }
    setEntryUnit(key === 'target_kcal' ? preferences.energyUnit : 'g');
    const raw = fields[key];
    if (!raw.trim()) {
      setEntry('');
      return;
    }
    const displayed = key === 'target_kcal' ? energyValue(Number(raw), preferences.energyUnit) : Number(raw);
    setEntry(displayed == null ? '' : String(Math.round(displayed * 10) / 10));
  };

  const confirmEditor = () => {
    if (!editing) return;
    const raw = entry.trim();
    if (editing === 'age' || editing === 'height') {
      const parsed = raw && raw !== '.' ? Number(raw) : null;
      setBio(prev => ({ ...prev, [editing]: parsed != null && Number.isFinite(parsed) ? parsed : null }));
      setEditing(null);
      setEntryUnit(null);
      return;
    }
    if (editing === 'weight') {
      const parsed = raw && raw !== '.' ? Number(raw) : null;
      const activeWeightUnit = entryUnit === 'lb' || entryUnit === 'kg' ? entryUnit : preferences.weightUnit;
      const canonicalKg =
        parsed != null && Number.isFinite(parsed)
          ? activeWeightUnit === 'lb'
            ? parsed / KG_TO_LB
            : parsed
          : null;
      setBio(prev => ({ ...prev, weightKg: canonicalKg }));
      setEditing(null);
      setEntryUnit(null);
      return;
    }
    let nextValue = '';
    if (raw && raw !== '.') {
      if (editing === 'target_kcal') {
        const activeEnergyUnit = entryUnit === 'kJ' || entryUnit === 'kcal' ? entryUnit : preferences.energyUnit;
        const canonicalKcal = toCanonicalKcal(Number(raw), activeEnergyUnit);
        nextValue = String(Math.round(canonicalKcal * 1000) / 1000);
      } else {
        nextValue = String(Number(raw));
      }
    }
    if (editing === 'target_kcal') {
      updateCalorieTarget(nextValue);
    } else {
      setFields(prev => ({ ...prev, [editing]: nextValue }));
      setSelectedMacroPreset(null);
      setDirty(true);
    }
    setEditing(null);
    setEntryUnit(null);
  };

  const clearEditor = () => {
    if (!editing) return;
    if (editing === 'age' || editing === 'height') {
      setBio(prev => ({ ...prev, [editing]: null }));
      setEditing(null);
      setEntryUnit(null);
      return;
    }
    if (editing === 'weight') {
      setBio(prev => ({ ...prev, weightKg: null }));
      setEditing(null);
      setEntryUnit(null);
      return;
    }
    if (editing !== 'target_kcal') {
      setSelectedMacroPreset(null);
    }
    setFields(prev => ({ ...prev, [editing]: '' }));
    setEditing(null);
    setEntryUnit(null);
    setDirty(true);
  };

  const isEditingMacroField =
    editing === 'protein_g' ||
    editing === 'carbs_g' ||
    editing === 'fat_g' ||
    editing === 'fiber_g';

  const applyMacroPreset = (presetId: MacroPresetId) => {
    const presetFields = macroPresetFields(targetKcalNum ?? anchorKcal, presetId);
    setFields(prev => ({ ...prev, ...presetFields }));
    setSelectedMacroPreset(presetId);
    if (isEditingMacroField) {
      setEditing(null);
      setEntryUnit(null);
    }
    setDirty(true);
  };

  const clearMacros = () => {
    setFields(prev => ({
      ...prev,
      protein_g: '',
      carbs_g: '',
      fat_g: '',
      fiber_g: '',
    }));
    setSelectedMacroPreset(null);
    setShowMacroAdjust(false);
    if (isEditingMacroField) {
      setEditing(null);
      setEntryUnit(null);
    }
    setDirty(true);
  };

  const setTargetEnabled = (enabled: boolean) => {
    if (enabled) {
      updateCalorieTarget(targetKcalNum == null ? String(anchorKcal) : fields.target_kcal);
      return;
    }
    if (effectiveMode !== 'observe') setLastActiveMode(effectiveMode);
    setMode('observe');
    if (editing === 'target_kcal') {
      setEditing(null);
      setEntryUnit(null);
    }
    setDirty(true);
  };

  const isEditingTargetField = editing === 'target_kcal';
  const isEditingBioField = editing === 'age' || editing === 'height' || editing === 'weight';

  const editorMeta = (() => {
    if (!editing) return null;
    const parsed = entry.trim() ? Number(entry) : null;
    switch (editing) {
      case 'target_kcal':
        return {
          unit: preferences.energyUnit,
          hint: 'Daily energy target',
          allowDecimal: false,
          maxDecimals: 0,
          confirmDisabled: parsed != null && (!Number.isFinite(parsed) || parsed <= 0),
        };
      case 'protein_g':
      case 'carbs_g':
      case 'fat_g':
      case 'fiber_g':
        return {
          unit: 'g',
          hint: `${editing.replace('_g', '').replace(/^\w/, c => c.toUpperCase())} daily target`,
          allowDecimal: true,
          maxDecimals: 1,
          confirmDisabled: parsed != null && (!Number.isFinite(parsed) || parsed < 0),
        };
      case 'age':
        return {
          unit: 'yrs',
          hint: 'Age (18+ years)',
          allowDecimal: false,
          maxDecimals: 0,
          confirmDisabled: parsed != null && (!Number.isFinite(parsed) || parsed < 18 || parsed > 120),
        };
      case 'height':
        return {
          unit: 'cm',
          hint: 'Height in centimeters',
          allowDecimal: true,
          maxDecimals: 1,
          confirmDisabled: parsed != null && (!Number.isFinite(parsed) || parsed <= 0),
        };
      case 'weight':
        return {
          unit: preferences.weightUnit,
          hint: `Body weight (${preferences.weightUnit})`,
          allowDecimal: true,
          maxDecimals: 1,
          confirmDisabled: parsed != null && (!Number.isFinite(parsed) || parsed <= 0),
        };
    }
  })();

  const paceColor =
    pace.tone === 'warning'
      ? colors.warning
      : pace.tone === 'danger'
        ? colors.danger
        : pace.tone === 'success'
          ? colors.success
          : pace.tone === 'accent'
            ? colors.accent
            : colors.muted;

  const macroRows: readonly {
    key: 'protein_g' | 'carbs_g' | 'fat_g' | 'fiber_g';
    label: string;
    pct: string;
    dotColor: string;
  }[] = [
    { key: 'protein_g', label: 'Protein', pct: macros.totalKcal ? `${macros.proteinPct}%` : '', dotColor: macroColors.protein },
    { key: 'carbs_g', label: 'Carbs', pct: macros.totalKcal ? `${macros.carbsPct}%` : '', dotColor: macroColors.carbs },
    { key: 'fat_g', label: 'Fat', pct: macros.totalKcal ? `${macros.fatPct}%` : '', dotColor: macroColors.fat },
    { key: 'fiber_g', label: 'Fiber', pct: '', dotColor: colors.muted },
  ];

  const displayedTarget =
    targetKcalNum != null ? number(energyValue(targetKcalNum, preferences.energyUnit)) : '—';

  const handleSaveTargets = () =>
    void action.run(async () => {
      if (!isObserve && targetKcalNum == null) {
        throw new Error('Enter an energy target or turn off Daily calorie target');
      }
      await controller.saveGoal({
        mode: effectiveMode,
        target_kcal: isObserve ? null : targetKcalNum,
        protein_g: proteinNum,
        carbs_g: carbsNum,
        fat_g: fatNum,
        fiber_g: fiberNum,
        ...(selectedMacroPreset != null ? { macro_preset_id: selectedMacroPreset } : {}),
      });
      hapticSuccess();
      setDirty(false);
    });

  return (
    <View>
      {/* Clear Daily Calorie Target Switch */}
      <View style={styles.targetHeaderRow}>
        <Text style={styles.rowTitle}>Daily calorie target</Text>
        <HardwareSwitch
          value={!isObserve}
          disabled={action.busy}
          accessibilityLabel="Daily calorie target"
          onValueChange={setTargetEnabled}
        />
      </View>
      {targetTogglePending ? (
        <Text accessibilityLiveRegion="polite" style={styles.targetSaveHint}>Save targets to apply this change.</Text>
      ) : null}

      {isObserve ? (
        <View style={styles.observeBanner}>
          <Text style={styles.observeTitle}>Observe mode</Text>
          <Text style={styles.microText}>
            Keep logging meals without a daily calorie target.
          </Text>
        </View>
      ) : (
        <>
          {/* Big Tabular Calorie Readout + Unambiguous Daily Deficit/Surplus Line */}
          <View style={styles.heroBlock}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Daily calorie target ${displayedTarget} ${preferences.energyUnit}. Tap to edit`}
              disabled={action.busy}
              onPress={() => {
                hapticSelection();
                openEditor('target_kcal');
              }}
              style={({ pressed }) => [styles.heroReadout, pressed && { opacity: 0.72 }]}
            >
              <Text
                style={[
                  styles.heroNumber,
                  targetKcalNum == null && { color: colors.muted, opacity: 0.45 },
                  editing === 'target_kcal' && { color: colors.accent, opacity: 1 },
                ]}
              >
                {displayedTarget}
              </Text>
              <Text style={styles.heroUnit}>{preferences.energyUnit}</Text>
            </Pressable>

            {pace.text ? (
              <Text style={[styles.paceLabel, { color: paceColor }]}>
                {pace.text}
              </Text>
            ) : null}
          </View>

          {/* Unified Goal & Calorie Tick-Ruler */}
          <CalorieTickRuler
            valueKcal={targetKcalNum}
            anchorKcal={anchorKcal}
            tdeeKcal={tdeeKcal}
            guidedBounds={guidedBounds}
            energyUnit={preferences.energyUnit}
            weightUnit={preferences.weightUnit}
            disabled={action.busy || guidedInfeasible}
            onDragStateChange={onRulerDragStateChange}
            onChangeKcal={nextKcal => {
              updateCalorieTarget(String(nextKcal));
              if (editing === 'target_kcal') {
                setEditing(null);
                setEntryUnit(null);
              }
            }}
          />

          {/* Manual goal mode pills only when TDEE is unset so users without biometrics can pick Lose/Maintain/Gain */}
          {tdeeKcal == null ? (
            <View style={styles.manualModeRow} accessibilityRole="radiogroup" accessibilityLabel="Goal mode">
              {MANUAL_MODES.map(item => (
                <BarePill
                  key={item.id}
                  label={item.label}
                  compact
                  flex
                  selected={effectiveMode === item.id}
                  accessibilityRole="radio"
                  disabled={action.busy}
                  onPress={() => {
                    setMode(item.id);
                    setLastActiveMode(item.id);
                    setDirty(true);
                  }}
                />
              ))}
            </View>
          ) : null}

          {/* Neutral policy notice when guided bounds are infeasible or manual override exceeds policy */}
          {guidedBoundsResult?.status === 'infeasible' ? (
            <Text style={[styles.microText, styles.policyNotice]}>{guidedBoundsResult.reason}</Text>
          ) : manualNotice ? (
            <Text style={[styles.microText, styles.policyNotice]}>{manualNotice}</Text>
          ) : null}

          {/* Inline NumericEditor when editing daily calories */}
          {isEditingTargetField && editorMeta ? (
            <View style={styles.editorBand}>
              <NumericEditor
                value={entry}
                onChange={setEntry}
                unit={editorMeta.unit}
                hint={editorMeta.hint}
                allowDecimal={editorMeta.allowDecimal}
                maxDecimals={editorMeta.maxDecimals}
                allowEmpty
              disabled={action.busy}
                confirmDisabled={editorMeta.confirmDisabled}
                confirmLabel="Apply value"
                cancelLabel="Cancel"
                clearLabel="Clear target"
                onConfirm={confirmEditor}
                onClear={clearEditor}
                onCancel={() => setEditing(null)}
              />
            </View>
          ) : null}
        </>
      )}

      <Hairline marginVertical={14} />

      {/* Macro Presets + Proportion Bar + Compact Readout / Optional Fine-Tune */}
      <View style={styles.sectionHeader}>
        <DimLabel>MACROS</DimLabel>
        <View style={styles.macroHeaderRight}>
          {macros.totalKcal != null ? (
            <Text style={styles.microTabular}>
              = {energy(macros.totalKcal, preferences.energyUnit)}
            </Text>
          ) : null}
          <BarePill
            label={showMacroAdjust ? 'Done' : 'Adjust'}
            compact
            selected={showMacroAdjust}
            accessibilityLabel={showMacroAdjust ? 'Hide manual macro steppers' : 'Fine-tune macro targets manually'}
            disabled={action.busy}
            onPress={() => setShowMacroAdjust(open => !open)}
          />
        </View>
      </View>

      <View style={styles.presetRow} accessibilityRole="radiogroup" accessibilityLabel="Macro preset">
        <BarePill
          label="None"
          compact
          selected={!hasAnyMacro}
          accessibilityRole="radio"
          disabled={action.busy}
          onPress={clearMacros}
        />
        {MACRO_PRESETS.map(preset => (
          <BarePill
            key={preset.id}
            label={preset.label}
            compact
            selected={selectedMacroPreset === preset.id}
            accessibilityRole="radio"
            accessibilityLabel={`${preset.label} macro preset (${preset.proteinPct}% protein, ${preset.carbsPct}% carbs, ${preset.fatPct}% fat)`}
            disabled={action.busy}
            onPress={() => applyMacroPreset(preset.id)}
          />
        ))}
      </View>

      {hasAnyMacro || showMacroAdjust ? (
        <MacroProportionBar
          proteinG={proteinNum ?? 0}
          carbsG={carbsNum ?? 0}
          fatG={fatNum ?? 0}
          height={7}
          gap={2}
          style={styles.macroBar}
        />
      ) : null}

      {showMacroAdjust ? (
        macroRows.map((row, index) => {
          const raw = fields[row.key];
          const parsed = parseNonNegative(raw);
          return (
            <FlatRow key={row.key} last={index === macroRows.length - 1} style={styles.macroRow}>
              <View style={styles.macroLeft}>
                <View style={[styles.dot, { backgroundColor: row.dotColor }]} />
                <Text style={styles.rowTitle}>{row.label}</Text>
                {row.pct ? <Text style={styles.microTabular}>{row.pct}</Text> : null}
              </View>
              <View style={styles.macroControls}>
                <NudgeButton
                  text="−"
                  accessibilityLabel={`Decrease ${row.label} by 5 grams`}
                  disabled={action.busy || (parsed ?? 0) <= 0}
                  onPress={() => {
                    setFields(prev => ({ ...prev, [row.key]: nudgeMacroGrams(prev[row.key], -5) }));
                    setSelectedMacroPreset(null);
                    setDirty(true);
                  }}
                />
                <View style={styles.macroValueSlot}>
                  <DottedValue
                    value={number(parsed, 1)}
                    unit="g"
                    size={fontSize.t16}
                    active={editing === row.key}
                    accessibilityLabel={`Edit ${row.label} target`}
                    onPress={() => openEditor(row.key)}
                  />
                </View>
                <NudgeButton
                  text="+"
                  accessibilityLabel={`Increase ${row.label} by 5 grams`}
                  disabled={action.busy}
                  onPress={() => {
                    setFields(prev => ({ ...prev, [row.key]: nudgeMacroGrams(prev[row.key], 5) }));
                    setSelectedMacroPreset(null);
                    setDirty(true);
                  }}
                />
              </View>
            </FlatRow>
          );
        })
      ) : hasAnyMacro ? (
        <View style={styles.macroStrip}>
          {macroRows.map(row => {
            const parsed =
              row.key === 'protein_g'
                ? proteinNum
                : row.key === 'carbs_g'
                  ? carbsNum
                  : row.key === 'fat_g'
                    ? fatNum
                    : fiberNum;
            const isActive = editing === row.key;
            return (
              <Pressable
                key={row.key}
                accessibilityRole="button"
                accessibilityLabel={`Edit ${row.label} target (${parsed != null ? `${number(parsed, 1)} g` : 'unset'})`}
                disabled={action.busy}
                onPress={() => {
                  hapticSelection();
                  openEditor(row.key);
                }}
                style={({ pressed }) => [styles.macroSummaryCol, pressed && { opacity: 0.72 }]}
              >
                <View style={styles.macroSummaryHead}>
                  <View style={[styles.dot, { backgroundColor: row.dotColor }]} />
                  <Text numberOfLines={1} style={styles.bioLabel}>
                    {row.label}
                  </Text>
                </View>
                <Text style={[styles.macroSummaryVal, isActive && { color: colors.accent }]}>
                  {parsed != null ? `${number(parsed, 1)} g` : '—'}
                </Text>
                <Text style={styles.macroSummaryPct}>{row.pct || ' '}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* Inline NumericEditor when editing a macro target */}
      {isEditingMacroField && editorMeta ? (
        <View style={styles.editorBand}>
          <NumericEditor
            value={entry}
            onChange={setEntry}
            unit={editorMeta.unit}
            hint={editorMeta.hint}
            allowDecimal={editorMeta.allowDecimal}
            maxDecimals={editorMeta.maxDecimals}
            allowEmpty
            disabled={action.busy}
            confirmDisabled={editorMeta.confirmDisabled}
            confirmLabel="Apply value"
            cancelLabel="Cancel"
            clearLabel="Clear target"
            onConfirm={confirmEditor}
            onClear={clearEditor}
            onCancel={() => setEditing(null)}
          />
        </View>
      ) : null}

      {dirty ? (
        <View style={styles.saveBlock}>
          <Text style={styles.microText}>From {localDate()}</Text>
          <ConsolePrimaryButton
            label="Save targets"
            disabled={action.busy}
            onPress={handleSaveTargets}
          />
          <ErrorMessage message={action.error} />
        </View>
      ) : null}

      <Hairline marginVertical={14} />

      {/* TDEE · Mifflin–St Jeor */}
      <DimLabel style={styles.tdeeHeading}>TDEE</DimLabel>

      {!adult ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityLabel="Confirm I am 18 or older"
          accessibilityState={{ checked: adult, disabled: action.busy }}
          disabled={action.busy}
          onPress={() => {
            hapticSelection();
            setAdult(true);
          }}
          style={styles.adultRow}
        >
          <View style={styles.adultCheck} />
          <Text style={styles.microText}>18+</Text>
        </Pressable>
      ) : null}

      {/* Gender */}
      <View style={styles.controlBlock}>
        <Text style={styles.bioLabel}>Gender</Text>
        <View style={styles.pillRow} accessibilityRole="radiogroup" accessibilityLabel="Gender">
          {GENDER_OPTIONS.map(option => (
            <BarePill
              key={option.coefficient}
              label={option.label}
              compact
              selected={coefficient === option.coefficient}
              accessibilityRole="radio"
              disabled={action.busy}
              onPress={() => setCoefficient(option.coefficient)}
            />
          ))}
        </View>
      </View>

      {/* Activity */}
      <View style={styles.controlBlock}>
        <Text style={styles.bioLabel}>Activity</Text>
        <View style={styles.pillRow} accessibilityRole="radiogroup" accessibilityLabel="Activity level">
          {ACTIVITY_LEVELS.map(level => (
            <BarePill
              key={level.factor}
              label={level.label}
              compact
              flex
              selected={bio.activity === level.factor}
              accessibilityRole="radio"
              disabled={action.busy}
              accessibilityLabel={`Activity ${level.label} (${level.factor})`}
              onPress={() => setBio(prev => ({ ...prev, activity: level.factor }))}
            />
          ))}
        </View>
      </View>

      {/* Compact Tappable Age / Height / Weight DottedValues */}
      <View style={styles.bioStrip}>
        <View style={styles.bioCol}>
          <Text style={styles.bioLabel}>Age</Text>
          <DottedValue
            value={number(bio.age)}
            unit="y"
            size={fontSize.t18}
            active={editing === 'age'}
            accessibilityLabel="Edit age in years"
            onPress={() => openEditor('age')}
          />
        </View>
        <View style={styles.bioCol}>
          <Text style={styles.bioLabel}>Height</Text>
          <DottedValue
            value={number(bio.height, 1)}
            unit="cm"
            size={fontSize.t18}
            active={editing === 'height'}
            accessibilityLabel="Edit height in cm"
            onPress={() => openEditor('height')}
          />
        </View>
        <View style={styles.bioCol}>
          <Text style={styles.bioLabel}>Weight</Text>
          <DottedValue
            value={number(displayBioWeight, 1)}
            unit={preferences.weightUnit}
            size={fontSize.t18}
            active={editing === 'weight'}
            accessibilityLabel={`Edit weight in ${preferences.weightUnit}`}
            onPress={() => openEditor('weight')}
          />
        </View>
      </View>

      {/* Inline NumericEditor for Biometrics */}
      {isEditingBioField && editorMeta ? (
        <View style={styles.editorBand}>
          <NumericEditor
            value={entry}
            onChange={setEntry}
            unit={editorMeta.unit}
            hint={editorMeta.hint}
            allowDecimal={editorMeta.allowDecimal}
            maxDecimals={editorMeta.maxDecimals}
            allowEmpty
            confirmDisabled={editorMeta.confirmDisabled}
            confirmLabel="Apply value"
            cancelLabel="Cancel"
            clearLabel="Clear"
            onConfirm={confirmEditor}
            onClear={clearEditor}
            onCancel={() => setEditing(null)}
          />
        </View>
      ) : null}

      {/* Live BMR x Activity = TDEE Line + Notices */}
      {estimate.value ? (
        <View style={styles.tdeeReadout}>
          <Text style={styles.microTabular}>
            BMR {number(energyValue(estimate.value.bmrKcal, preferences.energyUnit))} × {bio.activity} ={' '}
            {number(energyValue(estimate.value.maintenanceKcal, preferences.energyUnit))}
          </Text>
          {estimate.value.notices.map(notice => (
            <Text key={notice} style={[styles.microText, { color: colors.warning, opacity: 1 }]}>
              {notice}
            </Text>
          ))}
        </View>
      ) : null}
      <ErrorMessage message={estimate.error} />

    </View>
  );
}

const styles = StyleSheet.create({
  targetHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    minHeight: 36,
    marginBottom: 8,
  },
  targetSaveHint: {
    ...fontFace('medium'),
    fontSize: fontSize.t12,
    color: colors.muted,
    marginBottom: 8,
  },
  observeBanner: {
    gap: 4,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.surface,
  },
  observeTitle: {
    ...fontFace('bold'),
    fontSize: 15,
    color: colors.ink,
  },
  heroBlock: {
    gap: 2,
  },
  heroReadout: {
    flexDirection: 'row',
    alignItems: 'baseline',
    alignSelf: 'flex-start',
    gap: 4,
    minHeight: 42,
  },
  heroNumber: {
    ...fontFace('extrabold'),
    ...tabularNums,
    fontSize: 38,
    lineHeight: 42,
    letterSpacing: -1.1,
    color: colors.ink,
  },
  heroUnit: {
    ...fontFace('semibold'),
    fontSize: fontSize.t14,
    color: colors.muted,
  },
  paceLabel: {
    ...fontFace('bold'),
    ...tabularNums,
    fontSize: 13.5,
    lineHeight: 19,
  },
  manualModeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 8,
  },
  policyNotice: {
    color: colors.warning,
    opacity: 1,
    marginTop: 8,
  },
  editorBand: {
    marginTop: 12,
    paddingVertical: 12,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.hairline,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 10,
  },
  macroHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  presetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    marginBottom: 12,
  },
  macroBar: {
    marginBottom: 10,
  },
  macroStrip: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  macroSummaryCol: {
    flex: 1,
    minWidth: 0,
    gap: 3,
    paddingVertical: 4,
  },
  macroSummaryHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  macroSummaryVal: {
    ...fontFace('bold'),
    ...tabularNums,
    fontSize: fontSize.t16,
    color: colors.ink,
  },
  macroSummaryPct: {
    ...fontFace('medium'),
    ...tabularNums,
    fontSize: 11.5,
    color: colors.muted,
    opacity: 0.78,
  },
  tdeeHeading: {
    marginBottom: 10,
  },
  macroRow: {
    paddingVertical: 8,
  },
  macroLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  rowTitle: {
    ...fontFace('bold'),
    fontSize: 15,
    color: colors.ink,
  },
  macroControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  macroValueSlot: {
    minWidth: 62,
    alignItems: 'center',
  },
  adultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 44,
    marginBottom: 8,
  },
  adultCheck: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    borderColor: colors.border,
  },
  controlBlock: {
    gap: 6,
    marginBottom: 12,
  },
  pillRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
  },
  bioStrip: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    marginTop: 2,
  },
  bioCol: {
    flex: 1,
    gap: 2,
  },
  bioLabel: {
    ...fontFace('semibold'),
    fontSize: 11.5,
    color: colors.muted,
    opacity: 0.78,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  tdeeReadout: {
    marginTop: 10,
    gap: 4,
  },
  microText: {
    ...fontFace('medium'),
    fontSize: 12.5,
    lineHeight: 18,
    color: colors.muted,
    opacity: 0.82,
  },
  microTabular: {
    ...fontFace('medium'),
    ...tabularNums,
    fontSize: 12.5,
    lineHeight: 18,
    color: colors.muted,
    opacity: 0.85,
  },
  saveBlock: {
    marginTop: 16,
    gap: 8,
  },
});
