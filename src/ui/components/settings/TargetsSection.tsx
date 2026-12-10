import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useAction, useAppRuntime } from '../../../app/AppRuntimeContext';
import type { AppPreferences } from '../../../app/controller';
import type { GoalPeriod, TargetEstimate } from '../../../domain';
import { hapticSelection, hapticSuccess } from '../../haptics';
import { colors, fontFace, fontSize, macroColors, SCREEN_GUTTER, spacing, tabularNums, useLayoutClass } from '../../tokens';
import { DoopIcon } from '../DoopIcons';
import { MacroProportionBar, NumericEditor } from '../doop';
import { computeScrollTargetAboveKeyboard } from '../keyboardScrollMath';
import { DottedValue, energy, energyValue, ErrorMessage, number, toCanonicalKcal, useKeyboardHeight } from '../primitives';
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
  type MacroPreset,
} from './settingsMath';
import { BarePill, ConsolePrimaryButton, DimLabel, FlatRow, Hairline, HardwareSwitch, NudgeButton } from './shared';

export interface TargetsSectionProps {
  goal: GoalPeriod | null;
  preferences: AppPreferences;
  scrollToTopSignal?: number | undefined;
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

const PRESET_ROW_1 = MACRO_PRESETS.slice(0, 3);
const PRESET_ROW_2 = MACRO_PRESETS.slice(3, 5);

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

function macroPresetFields(kcal: number, preset: MacroPreset) {
  const { proteinG, carbsG, fatG, fiberG } = computeMacroPresetGrams(kcal, preset);
  return {
    protein_g: String(proteinG),
    carbs_g: String(carbsG),
    fat_g: String(fatG),
    fiber_g: String(fiberG),
  };
}

/** Targets instrument: daily calorie ruler, evidence-based macro presets, collapsible estimator, and sticky save bar. */
export function TargetsSection({
  goal,
  preferences,
  scrollToTopSignal = 0,
  onRulerDragStateChange,
}: TargetsSectionProps) {
  const { controller } = useAppRuntime();
  const action = useAction();
  const keyboardHeight = useKeyboardHeight();
  const { height: windowHeight } = useWindowDimensions();
  const { isExpanded } = useLayoutClass();
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const editorBandRef = useRef<ComponentRef<typeof View>>(null);
  const estimatorBodyRef = useRef<ComponentRef<typeof View>>(null);
  const scrollYRef = useRef(0);
  const pendingEditorScrollRef = useRef(false);
  const pendingEstimatorScrollRef = useRef(false);
  const [rulerDragging, setRulerDragging] = useState(false);

  useEffect(() => {
    if (scrollToTopSignal > 0) {
      scrollYRef.current = 0;
      scrollRef.current?.scrollTo({ y: 0, animated: false });
    }
  }, [scrollToTopSignal]);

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
  const [selectedMacroPreset, setSelectedMacroPreset] = useState<MacroPreset | null>(null);
  const [showMacroAdjust, setShowMacroAdjust] = useState(false);
  const [showEstimator, setShowEstimator] = useState(false);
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
    setSelectedMacroPreset(null);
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

  // Mifflin–St Jeor maintenance estimator inputs (weight stored canonically in kg so kg/lb switches preserve drafts)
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

  // Compute maintenance estimate & documented policy bounds (1,500 kcal floor + 1% body weight/wk cap)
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
  const effectiveMode = deriveGoalModeFromTarget(targetKcalNum, tdeeKcal, mode, isObserve);
  const anchorKcal = guidedUseKcal ?? tdeeKcal ?? 2000;

  const pace = formatDeltaPace(targetKcalNum, tdeeKcal, effectiveMode, preferences.energyUnit);

  const manualNotice = isObserve
    ? null
    : describeManualPolicyNotice(targetKcalNum, unroundedMaintenanceKcal, activePolicy);

  const macros = computeMacroBreakdown(proteinNum, carbsNum, fatNum);
  const macrosDiverge =
    !isObserve &&
    targetKcalNum != null &&
    macros.totalKcal != null &&
    Math.abs(macros.totalKcal - targetKcalNum) > 25;

  const displayBioWeight =
    bio.weightKg == null
      ? null
      : preferences.weightUnit === 'lb'
        ? bio.weightKg * KG_TO_LB
        : bio.weightKg;

  const handleRulerDragChange = (dragging: boolean) => {
    setRulerDragging(dragging);
    onRulerDragStateChange?.(dragging);
  };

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

  const scrollNodeIntoView = useCallback(
    (node: ComponentRef<typeof View> | null, topMargin: number) => {
      const scrollNode = scrollRef.current as
        | (ComponentRef<typeof ScrollView> & {
            measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void;
          })
        | null;
      const targetNode = node as
        | (ComponentRef<typeof View> & {
            measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void;
          })
        | null;
      if (
        typeof scrollNode?.measureInWindow !== 'function' ||
        typeof targetNode?.measureInWindow !== 'function'
      ) {
        return;
      }
      scrollNode.measureInWindow((_sx, scrollTop, _sw, scrollHeight) => {
        targetNode.measureInWindow?.((_nx, nodeTop, _nw, nodeHeight) => {
          if (nodeHeight <= 0) return;
          const targetY = computeScrollTargetAboveKeyboard({
            currentScrollY: scrollYRef.current,
            scrollViewTop: scrollTop,
            scrollViewHeight: scrollHeight,
            nodeTop,
            nodeHeight,
            windowHeight,
            keyboardHeight: 0,
            bottomMargin: 16,
            topMargin,
          });
          if (targetY != null) {
            scrollRef.current?.scrollTo({ y: targetY, animated: true });
          }
        });
      });
    },
    [windowHeight],
  );

  const scheduleEditorScroll = useCallback(() => {
    requestAnimationFrame(() => {
      scrollNodeIntoView(editorBandRef.current, 76);
    });
  }, [scrollNodeIntoView]);

  const scheduleEstimatorScroll = useCallback(() => {
    requestAnimationFrame(() => {
      scrollNodeIntoView(estimatorBodyRef.current, 56);
    });
  }, [scrollNodeIntoView]);

  useEffect(() => {
    if (!editing) {
      pendingEditorScrollRef.current = false;
      return;
    }
    pendingEditorScrollRef.current = true;
    scheduleEditorScroll();
    const timer = setTimeout(() => {
      if (pendingEditorScrollRef.current) {
        scrollNodeIntoView(editorBandRef.current, 76);
        pendingEditorScrollRef.current = false;
      }
    }, 120);
    return () => clearTimeout(timer);
  }, [dirty, editing, scheduleEditorScroll, scrollNodeIntoView]);

  useEffect(() => {
    if (!showEstimator) {
      pendingEstimatorScrollRef.current = false;
      return;
    }
    pendingEstimatorScrollRef.current = true;
    scheduleEstimatorScroll();
    const timer = setTimeout(() => {
      if (pendingEstimatorScrollRef.current) {
        scrollNodeIntoView(estimatorBodyRef.current, 56);
        pendingEstimatorScrollRef.current = false;
      }
    }, 120);
    return () => clearTimeout(timer);
  }, [scheduleEstimatorScroll, scrollNodeIntoView, showEstimator]);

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

  /** Apply keypad edits live on every keypress so users can switch fields seamlessly without tapping a checkmark. */
  const handleEntryChange = (nextRaw: string) => {
    setEntry(nextRaw);
    if (!editing) return;
    const raw = nextRaw.trim();

    if (editing === 'age') {
      if (!raw || raw === '.') {
        setBio(prev => ({ ...prev, age: null }));
        return;
      }
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 18 && parsed <= 120) {
        setBio(prev => ({ ...prev, age: parsed }));
      } else {
        setBio(prev => ({ ...prev, age: null }));
      }
      return;
    }

    if (editing === 'height') {
      if (!raw || raw === '.') {
        setBio(prev => ({ ...prev, height: null }));
        return;
      }
      const parsed = Number(raw);
      setBio(prev => ({ ...prev, height: Number.isFinite(parsed) && parsed > 0 ? parsed : null }));
      return;
    }

    if (editing === 'weight') {
      if (!raw || raw === '.') {
        setBio(prev => ({ ...prev, weightKg: null }));
        return;
      }
      const parsed = Number(raw);
      const activeWeightUnit = entryUnit === 'lb' || entryUnit === 'kg' ? entryUnit : preferences.weightUnit;
      const canonicalKg =
        Number.isFinite(parsed) && parsed > 0
          ? activeWeightUnit === 'lb'
            ? parsed / KG_TO_LB
            : parsed
          : null;
      setBio(prev => ({ ...prev, weightKg: canonicalKg }));
      return;
    }

    if (editing === 'target_kcal') {
      if (!raw || raw === '.') {
        updateCalorieTarget('');
        return;
      }
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        const activeEnergyUnit = entryUnit === 'kJ' || entryUnit === 'kcal' ? entryUnit : preferences.energyUnit;
        const canonicalKcal = toCanonicalKcal(parsed, activeEnergyUnit);
        updateCalorieTarget(String(Math.round(canonicalKcal * 1000) / 1000));
      }
      return;
    }

    // Macro gram fields (protein_g, carbs_g, fat_g, fiber_g)
    if (!raw || raw === '.') {
      setFields(prev => ({ ...prev, [editing]: '' }));
      setSelectedMacroPreset(null);
      setDirty(true);
      return;
    }
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      setFields(prev => ({ ...prev, [editing]: String(parsed) }));
      setSelectedMacroPreset(null);
      setDirty(true);
    }
  };

  /** Clear the active field's value while keeping the keypad open for fast replacement entry. */
  const clearEditor = () => {
    if (!editing) return;
    handleEntryChange('');
  };

  const closeEditor = () => {
    setEditing(null);
    setEntryUnit(null);
  };

  const isEditingMacroField =
    editing === 'protein_g' ||
    editing === 'carbs_g' ||
    editing === 'fat_g' ||
    editing === 'fiber_g';

  const applyMacroPreset = (preset: MacroPreset) => {
    const presetFields = macroPresetFields(targetKcalNum ?? anchorKcal, preset);
    setFields(prev => ({ ...prev, ...presetFields }));
    setSelectedMacroPreset(preset);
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

  const handleDiscardTargets = () => {
    hapticSelection();
    setEditing(null);
    setEntry('');
    setEntryUnit(null);
    hydrateFromGoal();
  };

  const isEditingTargetField = editing === 'target_kcal';
  const isEditingBioField = editing === 'age' || editing === 'height' || editing === 'weight';

  const editorMeta = (() => {
    if (!editing) return null;
    switch (editing) {
      case 'target_kcal':
        return {
          unit: preferences.energyUnit,
          allowDecimal: false,
          maxDecimals: 0,
        };
      case 'protein_g':
      case 'carbs_g':
      case 'fat_g':
      case 'fiber_g':
        return {
          unit: 'g',
          allowDecimal: true,
          maxDecimals: 1,
        };
      case 'age':
        return {
          unit: 'yrs',
          allowDecimal: false,
          maxDecimals: 0,
        };
      case 'height':
        return {
          unit: 'cm',
          allowDecimal: true,
          maxDecimals: 1,
        };
      case 'weight':
        return {
          unit: preferences.weightUnit,
          allowDecimal: true,
          maxDecimals: 1,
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
      });
      hapticSuccess();
      setSelectedMacroPreset(null);
      setDirty(false);
    });

  const maxWidth = isExpanded ? 760 : 540;

  return (
    <View style={styles.root}>
      <ScrollView
        ref={scrollRef}
        scrollEnabled={!rulerDragging}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        scrollEventThrottle={16}
        onScroll={event => {
          scrollYRef.current = event.nativeEvent.contentOffset.y;
        }}
        onContentSizeChange={() => {
          if (pendingEditorScrollRef.current && editing) {
            scheduleEditorScroll();
          } else if (pendingEstimatorScrollRef.current && showEstimator) {
            scheduleEstimatorScroll();
          }
        }}
        style={styles.scroll}
        contentContainerStyle={[
          styles.scrollContent,
          { maxWidth },
          keyboardHeight > 0 && { paddingBottom: spacing.s32 + keyboardHeight },
        ]}
      >
        {/* Daily Calorie Target Switch */}
        <View style={styles.targetHeaderRow}>
          <Text style={styles.rowTitle}>Daily calorie target</Text>
          <HardwareSwitch
            value={!isObserve}
            disabled={action.busy}
            accessibilityLabel="Daily calorie target"
            onValueChange={setTargetEnabled}
          />
        </View>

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
              onDragStateChange={handleRulerDragChange}
              onChangeKcal={nextKcal => {
                updateCalorieTarget(String(nextKcal));
                if (editing === 'target_kcal') {
                  setEditing(null);
                  setEntryUnit(null);
                }
              }}
            />

            {/* Manual goal mode pills only when maintenance is unset so users without biometrics can pick Lose/Maintain/Gain */}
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
              <View
                ref={editorBandRef}
                onLayout={() => {
                  if (pendingEditorScrollRef.current) scheduleEditorScroll();
                }}
                style={styles.editorBand}
              >
                <NumericEditor
                  autoSave
                  value={entry}
                  onChange={handleEntryChange}
                  unit={editorMeta.unit}
                  allowDecimal={editorMeta.allowDecimal}
                  maxDecimals={editorMeta.maxDecimals}
                  allowEmpty
                  disabled={action.busy}
                  cancelLabel="Close keypad"
                  clearLabel="Clear"
                  onClear={clearEditor}
                  onCancel={closeEditor}
                />
              </View>
            ) : null}
          </>
        )}

        <Hairline marginVertical={16} />

        {/* Macro Presets + Proportion Bar + Compact Readout / Optional Fine-Tune */}
        <View style={styles.sectionHeader}>
          <DimLabel>MACROS</DimLabel>
          <View style={styles.macroHeaderRight}>
            {macros.totalKcal != null ? (
              <Text style={[styles.microTabular, macrosDiverge && { color: colors.warning, opacity: 1 }]}>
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

        <View style={styles.presetGrid} accessibilityRole="radiogroup" accessibilityLabel="Macro preset">
          <View style={styles.presetRow}>
            {PRESET_ROW_1.map(preset => (
              <BarePill
                key={preset.id}
                label={preset.label}
                compact
                flex
                selected={selectedMacroPreset?.id === preset.id}
                accessibilityRole="radio"
                accessibilityLabel={`${preset.label} macro preset (${preset.proteinPct}% protein, ${preset.carbsPct}% carbs, ${preset.fatPct}% fat)`}
                disabled={action.busy}
                onPress={() => applyMacroPreset(preset)}
              />
            ))}
          </View>
          <View style={styles.presetRow}>
            {PRESET_ROW_2.map(preset => (
              <BarePill
                key={preset.id}
                label={preset.label}
                compact
                flex
                selected={selectedMacroPreset?.id === preset.id}
                accessibilityRole="radio"
                accessibilityLabel={`${preset.label} macro preset (${preset.proteinPct}% protein, ${preset.carbsPct}% carbs, ${preset.fatPct}% fat)`}
                disabled={action.busy}
                onPress={() => applyMacroPreset(preset)}
              />
            ))}
            <BarePill
              label="None"
              compact
              flex
              selected={!hasAnyMacro}
              accessibilityRole="radio"
              accessibilityLabel="No macro targets"
              disabled={action.busy}
              onPress={clearMacros}
            />
          </View>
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
          <View
            ref={editorBandRef}
            onLayout={() => {
              if (pendingEditorScrollRef.current) scheduleEditorScroll();
            }}
            style={styles.editorBand}
          >
            <NumericEditor
              autoSave
              value={entry}
              onChange={handleEntryChange}
              unit={editorMeta.unit}
              allowDecimal={editorMeta.allowDecimal}
              maxDecimals={editorMeta.maxDecimals}
              allowEmpty
              disabled={action.busy}
              cancelLabel="Close keypad"
              clearLabel="Clear"
              onClear={clearEditor}
              onCancel={closeEditor}
            />
          </View>
        ) : null}

        <Hairline marginVertical={16} />

        {/* Collapsible Maintenance Calorie Estimator (Mifflin–St Jeor) */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Estimate maintenance calories"
          accessibilityState={{ expanded: showEstimator }}
          onPress={() => {
            hapticSelection();
            setShowEstimator(open => {
              const next = !open;
              if (!next && isEditingBioField) {
                closeEditor();
              }
              return next;
            });
          }}
          style={({ pressed }) => [styles.estimatorToggle, pressed && { opacity: 0.72 }]}
        >
          <View style={styles.estimatorToggleCopy}>
            <Text style={styles.rowTitle}>Estimate maintenance calories</Text>
            <Text style={[styles.microText, estimate.value && styles.estimatorResultSubtitle]}>
              {estimate.value
                ? `${energy(estimate.value.maintenanceKcal, preferences.energyUnit)}/day · BMR ${number(energyValue(estimate.value.bmrKcal, preferences.energyUnit))} × ${bio.activity}`
                : 'Optional calculator from age, size & activity'}
            </Text>
          </View>
          <DoopIcon
            name={showEstimator ? 'chevronDown' : 'chevronRight'}
            size={16}
            color={colors.muted}
          />
        </Pressable>

        {showEstimator ? (
          <View
            ref={estimatorBodyRef}
            onLayout={() => {
              if (pendingEstimatorScrollRef.current) scheduleEstimatorScroll();
            }}
            style={styles.estimatorBody}
          >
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
                <Text style={styles.microText}>Confirm 18 or older</Text>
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
              <View
                ref={editorBandRef}
                onLayout={() => {
                  if (pendingEditorScrollRef.current) scheduleEditorScroll();
                }}
                style={styles.editorBand}
              >
                <NumericEditor
                  autoSave
                  value={entry}
                  onChange={handleEntryChange}
                  unit={editorMeta.unit}
                  allowDecimal={editorMeta.allowDecimal}
                  maxDecimals={editorMeta.maxDecimals}
                  allowEmpty
                  cancelLabel="Close keypad"
                  clearLabel="Clear"
                  onClear={clearEditor}
                  onCancel={closeEditor}
                />
              </View>
            ) : null}

            {/* Live Estimate Readout + Apply Action */}
            {estimate.value ? (
              <View style={styles.estimateFooter}>
                <View style={styles.estimateFooterRow}>
                  <Text style={styles.microTabular}>
                    BMR {number(energyValue(estimate.value.bmrKcal, preferences.energyUnit))} × {bio.activity} ={' '}
                    {energy(estimate.value.maintenanceKcal, preferences.energyUnit)}
                  </Text>
                  {guidedUseKcal != null && (isObserve || targetKcalNum !== guidedUseKcal) ? (
                    <BarePill
                      label={`Apply ${number(energyValue(guidedUseKcal, preferences.energyUnit))}`}
                      accessibilityLabel={`Apply estimated maintenance ${energy(guidedUseKcal, preferences.energyUnit)}`}
                      compact
                      selected
                      disabled={action.busy}
                      onPress={() => updateCalorieTarget(String(guidedUseKcal))}
                    />
                  ) : null}
                </View>
                {estimate.value.notices.map(notice => (
                  <Text key={notice} style={[styles.microText, { color: colors.warning, opacity: 1 }]}>
                    {notice}
                  </Text>
                ))}
              </View>
            ) : null}
            <ErrorMessage message={estimate.error} />
          </View>
        ) : null}
      </ScrollView>

      {/* Sticky Bottom Save Bar (pinned above BottomThumbDock only when unsaved edits exist) */}
      {dirty ? (
        <View style={styles.stickyFooter}>
          <View style={[styles.stickyFooterInner, { maxWidth }]}>
            <ErrorMessage message={action.error} />
            <View style={styles.stickyFooterActions}>
              <BarePill
                label="Reset"
                accessibilityLabel="Discard unsaved target changes"
                disabled={action.busy}
                onPress={handleDiscardTargets}
                style={styles.resetPill}
              />
              <View style={styles.saveBtnFlex}>
                <ConsolePrimaryButton
                  label="Save targets"
                  disabled={action.busy}
                  onPress={handleSaveTargets}
                />
              </View>
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: SCREEN_GUTTER,
    paddingTop: spacing.s16,
    paddingBottom: spacing.s32,
  },
  targetHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    minHeight: 36,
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
  presetGrid: {
    gap: 6,
    marginBottom: 10,
  },
  presetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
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
  estimatorToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    minHeight: 48,
    paddingVertical: 4,
  },
  estimatorToggleCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  estimatorResultSubtitle: {
    ...tabularNums,
    color: colors.accent,
    opacity: 0.95,
  },
  estimatorBody: {
    marginTop: 12,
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
  estimateFooter: {
    marginTop: 12,
    gap: 6,
  },
  estimateFooterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    flexWrap: 'wrap',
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
  stickyFooter: {
    width: '100%',
    backgroundColor: colors.dock,
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
    paddingTop: 10,
    paddingBottom: 12,
  },
  stickyFooterInner: {
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: SCREEN_GUTTER,
    gap: 8,
  },
  stickyFooterActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  resetPill: {
    minHeight: 50,
    paddingHorizontal: 18,
  },
  saveBtnFlex: {
    flex: 1,
  },
});
