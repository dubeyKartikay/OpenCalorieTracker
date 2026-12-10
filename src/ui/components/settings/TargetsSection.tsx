import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useAction, useAppRuntime } from '../../../app/AppRuntimeContext';
import { localDate, type AppPreferences } from '../../../app/controller';
import type { GoalPeriod, TargetEstimate } from '../../../domain';
import { hapticSelection, hapticSuccess } from '../../haptics';
import { colors, fontFace, fontSize, macroColors, tabularNums } from '../../tokens';
import { MacroProportionBar, NumericEditor } from '../doop';
import { DottedValue, energy, energyValue, ErrorMessage, number, toCanonicalKcal } from '../primitives';
import { CalorieTickRuler } from './CalorieTickRuler';
import {
  computeMacroBreakdown,
  deriveGoalModeFromTarget,
  formatDeltaPace,
  KG_TO_LB,
  nudgeMacroGrams,
} from './settingsMath';
import { BarePill, ConsolePrimaryButton, DimLabel, FlatRow, Hairline, NudgeButton } from './shared';

export interface TargetsSectionProps {
  goal: GoalPeriod | null;
  preferences: AppPreferences;
  onRulerDragStateChange?: ((dragging: boolean) => void) | undefined;
}

type GoalFieldKey = 'target_kcal' | 'protein_g' | 'carbs_g' | 'fat_g' | 'fiber_g';
type BioFieldKey = 'age' | 'height' | 'weight';
type EditFieldKey = GoalFieldKey | BioFieldKey;
type EquationCoefficient = 5 | -161 | -78;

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

function parsePositive(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const val = Number(trimmed);
  return Number.isFinite(val) && val >= 0 ? val : null;
}

/** Targets instrument: unified goal & calorie slider, macro split, and Mifflin–St Jeor TDEE pin. */
export function TargetsSection({
  goal,
  preferences,
  onRulerDragStateChange,
}: TargetsSectionProps) {
  const { controller } = useAppRuntime();
  const action = useAction();

  const [lastGoalId, setLastGoalId] = useState(goal?.id ?? null);
  const [mode, setMode] = useState<GoalPeriod['mode']>(goal?.mode ?? 'observe');
  const [fields, setFields] = useState<Record<GoalFieldKey, string>>({
    target_kcal: goal?.target_kcal?.toString() ?? '',
    protein_g: goal?.protein_g?.toString() ?? '',
    carbs_g: goal?.carbs_g?.toString() ?? '',
    fat_g: goal?.fat_g?.toString() ?? '',
    fiber_g: goal?.fiber_g?.toString() ?? '',
  });
  const [editing, setEditing] = useState<EditFieldKey | null>(null);
  const [entry, setEntry] = useState('');
  const [dirty, setDirty] = useState(false);

  if ((goal?.id ?? null) !== lastGoalId) {
    setLastGoalId(goal?.id ?? null);
    setMode(goal?.mode ?? 'observe');
    setFields({
      target_kcal: goal?.target_kcal?.toString() ?? '',
      protein_g: goal?.protein_g?.toString() ?? '',
      carbs_g: goal?.carbs_g?.toString() ?? '',
      fat_g: goal?.fat_g?.toString() ?? '',
      fiber_g: goal?.fiber_g?.toString() ?? '',
    });
    setDirty(false);
  }

  // Mifflin–St Jeor TDEE pin inputs
  const [adult, setAdult] = useState(preferences.ageConfirmed18Plus);
  const [coefficient, setCoefficient] = useState<EquationCoefficient | null>(null);
  const [bio, setBio] = useState<{
    age: number | null;
    height: number | null;
    weight: number | null;
    activity: number;
  }>({
    age: null,
    height: null,
    weight: null,
    activity: 1.55,
  });

  // Always compute pure maintenance TDEE anchor so the unified slider drives deficit/surplus cleanly
  const estimate = useMemo<{ value: TargetEstimate | null; error: string | null }>(() => {
    if (!adult || coefficient === null || bio.age === null || bio.height === null || bio.weight === null) {
      return { value: null, error: null };
    }
    try {
      return {
        value: controller.estimateTargetPreview({
          adultConfirmed: true,
          ageYears: bio.age,
          heightCm: bio.height,
          weightKg: bio.weight / (preferences.weightUnit === 'lb' ? KG_TO_LB : 1),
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
  }, [adult, bio, coefficient, controller, preferences.weightUnit]);

  const targetKcalNum = parsePositive(fields.target_kcal);
  const proteinNum = parsePositive(fields.protein_g);
  const carbsNum = parsePositive(fields.carbs_g);
  const fatNum = parsePositive(fields.fat_g);

  const tdeeKcal = estimate.value ? Math.round(estimate.value.maintenanceKcal) : null;
  const isObserve = mode === 'observe';
  const effectiveMode = deriveGoalModeFromTarget(targetKcalNum, tdeeKcal, mode, isObserve);
  const rulerValueKcal = targetKcalNum ?? tdeeKcal ?? 2000;

  const pace = useMemo(
    () => formatDeltaPace(targetKcalNum, tdeeKcal, effectiveMode, preferences.energyUnit),
    [effectiveMode, preferences.energyUnit, targetKcalNum, tdeeKcal],
  );

  const macros = useMemo(
    () => computeMacroBreakdown(proteinNum, carbsNum, fatNum),
    [proteinNum, carbsNum, fatNum],
  );

  const makeGoal = (targetOverride = fields.target_kcal, modeOverride = effectiveMode) => ({
    mode: modeOverride,
    target_kcal: modeOverride === 'observe' ? null : targetOverride.trim() ? Number(targetOverride) : null,
    protein_g: fields.protein_g.trim() ? Number(fields.protein_g) : null,
    carbs_g: fields.carbs_g.trim() ? Number(fields.carbs_g) : null,
    fat_g: fields.fat_g.trim() ? Number(fields.fat_g) : null,
    fiber_g: fields.fiber_g.trim() ? Number(fields.fiber_g) : null,
  });

  const openEditor = (key: EditFieldKey) => {
    if (editing === key) {
      setEditing(null);
      return;
    }
    setEditing(key);
    if (key === 'age' || key === 'height' || key === 'weight') {
      const current = bio[key];
      setEntry(current == null ? '' : String(Math.round(current * 10) / 10));
      return;
    }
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
    if (editing === 'age' || editing === 'height' || editing === 'weight') {
      const parsed = raw && raw !== '.' ? Number(raw) : null;
      setBio(prev => ({ ...prev, [editing]: parsed != null && Number.isFinite(parsed) ? parsed : null }));
      setEditing(null);
      return;
    }
    const nextValue =
      raw && raw !== '.'
        ? String(editing === 'target_kcal' ? Math.round(toCanonicalKcal(Number(raw), preferences.energyUnit)) : Number(raw))
        : '';
    setFields(prev => ({ ...prev, [editing]: nextValue }));
    if (editing === 'target_kcal') {
      const parsedKcal = parsePositive(nextValue);
      setMode(deriveGoalModeFromTarget(parsedKcal, tdeeKcal, mode, false));
    }
    setEditing(null);
    setDirty(true);
  };

  const clearEditor = () => {
    if (!editing) return;
    if (editing === 'age' || editing === 'height' || editing === 'weight') {
      setBio(prev => ({ ...prev, [editing]: null }));
      setEditing(null);
      return;
    }
    setFields(prev => ({ ...prev, [editing]: '' }));
    setEditing(null);
    setDirty(true);
  };

  const toggleObserve = () => {
    if (isObserve) {
      const nextKcal = targetKcalNum ?? tdeeKcal ?? 2000;
      if (!fields.target_kcal.trim()) {
        setFields(prev => ({ ...prev, target_kcal: String(nextKcal) }));
      }
      setMode(deriveGoalModeFromTarget(nextKcal, tdeeKcal, 'maintain', false));
    } else {
      setMode('observe');
      if (editing === 'target_kcal') setEditing(null);
    }
    setDirty(true);
  };

  const isEditingGoalField =
    editing === 'target_kcal' ||
    editing === 'protein_g' ||
    editing === 'carbs_g' ||
    editing === 'fat_g' ||
    editing === 'fiber_g';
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
          confirmDisabled: parsed != null && (!Number.isFinite(parsed) || parsed < 0),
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
      if (!isObserve && !fields.target_kcal.trim()) {
        throw new Error('Enter an energy target or toggle Off');
      }
      await controller.saveGoal(makeGoal());
      hapticSuccess();
      setDirty(false);
    });

  return (
    <View>
      {/* Big Tabular Calorie Readout + Live Daily Delta + Observe Toggle */}
      <View style={styles.heroRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            isObserve
              ? 'Observe mode, no daily calorie limit. Tap to enable target'
              : `Daily calorie target ${displayedTarget} ${preferences.energyUnit}. Tap to edit`
          }
          disabled={action.busy}
          onPress={() => {
            hapticSelection();
            if (isObserve) {
              toggleObserve();
            } else {
              openEditor('target_kcal');
            }
          }}
          style={({ pressed }) => [styles.heroReadout, pressed && { opacity: 0.72 }]}
        >
          <Text
            style={[
              styles.heroNumber,
              (isObserve || targetKcalNum == null) && { color: colors.muted, opacity: 0.45 },
              editing === 'target_kcal' && !isObserve && { color: colors.accent, opacity: 1 },
            ]}
          >
            {isObserve ? 'OFF' : displayedTarget}
          </Text>
          {!isObserve ? (
            <Text style={styles.heroUnit}>{preferences.energyUnit}</Text>
          ) : null}
        </Pressable>

        <View style={styles.heroRight}>
          {pace.text ? (
            <Text numberOfLines={1} style={[styles.paceLabel, { color: paceColor }]}>
              {pace.text}
            </Text>
          ) : null}
          <BarePill
            label="Off"
            compact
            selected={isObserve}
            accessibilityLabel="Toggle daily calorie limit off"
            disabled={action.busy}
            onPress={toggleObserve}
          />
        </View>
      </View>

      {/* Unified Goal & Calorie Tick-Ruler */}
      {!isObserve ? (
        <CalorieTickRuler
          valueKcal={rulerValueKcal}
          tdeeKcal={tdeeKcal}
          energyUnit={preferences.energyUnit}
          weightUnit={preferences.weightUnit}
          disabled={action.busy}
          onDragStateChange={onRulerDragStateChange}
          onChangeKcal={nextKcal => {
            setFields(prev => ({ ...prev, target_kcal: String(nextKcal) }));
            setMode(deriveGoalModeFromTarget(nextKcal, tdeeKcal, mode, false));
            setDirty(true);
            if (editing === 'target_kcal') setEditing(null);
          }}
        />
      ) : null}

      {/* Inline NumericEditor when editing calories or macros */}
      {isEditingGoalField && editorMeta ? (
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
            clearLabel="Clear target"
            onConfirm={confirmEditor}
            onClear={clearEditor}
            onCancel={() => setEditing(null)}
          />
        </View>
      ) : null}

      <Hairline marginVertical={14} />

      {/* Macro Split */}
      {macros.totalKcal != null ? (
        <View style={styles.macroTotalRow}>
          <Text style={styles.microTabular}>
            = {energy(macros.totalKcal, preferences.energyUnit)}
          </Text>
        </View>
      ) : null}

      <MacroProportionBar
        proteinG={proteinNum ?? 0}
        carbsG={carbsNum ?? 0}
        fatG={fatNum ?? 0}
        height={7}
        gap={2}
        style={styles.macroBar}
      />

      {macroRows.map((row, index) => {
        const raw = fields[row.key];
        const parsed = parsePositive(raw);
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
                  setDirty(true);
                }}
              />
            </View>
          </FlatRow>
        );
      })}

      <Hairline marginVertical={14} />

      {/* TDEE · Mifflin–St Jeor */}
      <View style={styles.sectionHeader}>
        <DimLabel>TDEE</DimLabel>
        {tdeeKcal != null && (isObserve || targetKcalNum !== tdeeKcal) ? (
          <BarePill
            label={`Use ${number(energyValue(tdeeKcal, preferences.energyUnit))}`}
            accessibilityLabel="Set target to maintenance TDEE"
            compact
            selected
            disabled={action.busy}
            onPress={() => {
              setFields(prev => ({ ...prev, target_kcal: String(tdeeKcal) }));
              setMode('maintain');
              setDirty(true);
            }}
          />
        ) : null}
      </View>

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
            value={number(bio.weight, 1)}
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

      {/* Dirty State Save Footer */}
      {dirty ? (
        <View style={styles.saveBlock}>
          <Text style={styles.microText}>From {localDate()}</Text>
          <ConsolePrimaryButton
            label="Save targets"
            disabled={action.busy}
            onPress={handleSaveTargets}
          />
        </View>
      ) : null}
      <ErrorMessage message={action.error} />
    </View>
  );
}

const styles = StyleSheet.create({
  heroRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  heroReadout: {
    flexDirection: 'row',
    alignItems: 'baseline',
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
  heroRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flexShrink: 1,
  },
  paceLabel: {
    ...fontFace('bold'),
    ...tabularNums,
    fontSize: 13,
    flexShrink: 1,
    textAlign: 'right',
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
  macroTotalRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginBottom: 6,
  },
  macroBar: {
    marginBottom: 8,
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
