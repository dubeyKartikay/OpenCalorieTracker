import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { TargetEstimate } from '../../../domain';
import { colors, fontFace, macroColors } from '../../tokens';
import { DoopIcon } from '../DoopIcons';
import { MacroProportionBar } from '../doop/PortionAndMacro';
import { DottedValue, energy, energyValue, number, toCanonicalKcal } from '../primitives';
import { CalorieTickRuler } from '../settings/CalorieTickRuler';
import { MacroPresets } from '../settings/MacroPresets';
import { computeGuidedBounds, describeManualPolicyNotice } from '../settings/settingsMath';
import { BarePill, DimLabel } from '../settings/shared';
import { InlineEntry, type SetupEditor, ValueStrip } from './Controls';
import { coefficients, displayWeight, emptyMacros, goals, resolveMacros, resolveTarget, type MacroDraft, type Mode, type TargetInput } from './setup';

const rows = [
  ['protein_g', 'Protein', macroColors.protein], ['carbs_g', 'Carbs', macroColors.carbs],
  ['fat_g', 'Fat', macroColors.fat], ['fiber_g', 'Fiber', colors.muted],
] as const;

interface Props {
  mode: Mode;
  energyUnit: 'kcal' | 'kJ';
  weightUnit: 'kg' | 'lb';
  estimate: TargetEstimate | null;
  targetInput: TargetInput;
  setTargetInput: (value: TargetInput) => void;
  macroDraft: MacroDraft;
  setMacroDraft: (draft: MacroDraft) => void;
  editor: SetupEditor;
  setDragging: (dragging: boolean) => void;
}

function Calculation({ estimate, weightUnit, energyUnit }: Pick<Props, 'weightUnit' | 'energyUnit'> & { estimate: TargetEstimate }) {
  const [open, setOpen] = useState(false);
  const { inputs, dailyAdjustmentKcal, policy } = estimate.breakdown;
  const coefficient = inputs.equationCoefficient;
  return (
    <View>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)} style={styles.calculation}>
        <DoopIcon name="info" color={colors.muted} size={16} />
        <Text style={styles.note}>How it’s calculated</Text>
        <DoopIcon name={open ? 'chevronDown' : 'chevronRight'} color={colors.muted} size={16} />
      </Pressable>
      {open && <View style={styles.math}>
        <Text style={styles.note}>Mifflin–St Jeor · {coefficients.find(item => item.value === coefficient)?.label}</Text>
        <Text style={styles.note}>
          10 × {number(inputs.weightKg, 2)} kg + 6.25 × {number(inputs.heightCm, 2)} cm − 5 × {inputs.ageYears} {coefficient > 0 ? '+' : '−'} {Math.abs(coefficient)} = {energy(estimate.bmrKcal, 'kcal')}
        </Text>
        <Text style={styles.note}>
          {inputs.activityAssumption} activity · {number(estimate.bmrKcal)} × {inputs.activityFactor} = {energy(estimate.maintenanceKcal, 'kcal')}
        </Text>
        {dailyAdjustmentKcal !== 0 && <Text style={styles.note}>
          {number(displayWeight(estimate.appliedWeeklyRateKg, weightUnit), 2)} {weightUnit}/week · {dailyAdjustmentKcal > 0 ? '+' : '−'}{energy(Math.abs(dailyAdjustmentKcal), 'kcal')}/day
        </Text>}
        <Text style={styles.note}>Minimum {energy(policy.minimumKcal, energyUnit)} · Max 1% of body weight/week</Text>
        <Text style={styles.result}>Estimate · {energy(estimate.targetKcal, energyUnit)}/day</Text>
      </View>}
    </View>
  );
}

export function Targets({ mode, energyUnit, weightUnit, estimate, targetInput, setTargetInput, macroDraft, setMacroDraft, editor, setDragging }: Props) {
  const target = resolveTarget(targetInput, estimate);
  const macros = resolveMacros(macroDraft, target);
  const chooseMacros = (draft: MacroDraft) => { editor.close(); setMacroDraft(draft); };
  const editingEnergy = editor.active === 'energy';
  const maintenance = estimate?.maintenanceKcal ?? null;
  const policy = estimate?.breakdown.policy ?? null;
  const bounds = computeGuidedBounds(maintenance, policy);
  const notice = describeManualPolicyNotice(typeof targetInput === 'number' ? targetInput : null, maintenance, policy);
  const displayed = energyValue(target, energyUnit);
  return (
    <View style={styles.body}>
      <DimLabel>{goals[mode]}</DimLabel>
      <Pressable accessibilityRole="button" style={styles.hero}
        accessibilityLabel={`Edit daily target, ${target === null ? 'unset' : energy(target, energyUnit)}`}
        accessibilityState={{ expanded: editingEnergy }} onPress={() => editor.toggle('energy')}>
        <DottedValue active={editingEnergy} value={number(displayed)} size={42} />
        <Text style={styles.unit}>{energyUnit}/day</Text>
        <DoopIcon name="edit" size={18} color={colors.accent} />
      </Pressable>
      {editingEnergy && <InlineEntry editor={editor} entry={{
        field: 'energy', label: 'Daily target', unit: energyUnit, value: displayed,
        onChange: value => setTargetInput(value === null ? null : toCanonicalKcal(value, energyUnit)),
      }} />}
      <CalorieTickRuler valueKcal={target} anchorKcal={estimate?.targetKcal ?? 2000} tdeeKcal={maintenance}
        guidedBounds={bounds?.status === 'ok' ? bounds : null} disabled={bounds?.status === 'infeasible'}
        energyUnit={energyUnit} weightUnit={weightUnit} onDragStateChange={setDragging}
        onChangeKcal={value => {
          if (editingEnergy) editor.close();
          setTargetInput(value);
        }} />
      {notice && <Text style={styles.notice}>{notice}</Text>}
      {estimate && <>
        {targetInput === 'estimate'
          ? estimate.notices.map(text => <Text key={text} style={styles.notice}>{text}</Text>)
          : <BarePill label={`Use estimate · ${energy(estimate.targetKcal, energyUnit)}`} icon="undo"
              onPress={() => { editor.close(); setTargetInput('estimate'); }} />}
        <Calculation estimate={estimate} weightUnit={weightUnit} energyUnit={energyUnit} />
      </>}
      <DimLabel style={styles.macroLabel}>Macros · optional</DimLabel>
      {target === null && <Text style={styles.note}>Enter a daily target to use a preset.</Text>}
      <MacroPresets selected={'id' in macroDraft ? macroDraft : null} hasTarget={target !== null}
        empty={!('id' in macroDraft) && Object.values(macros).every(value => value === null)}
        onSelect={chooseMacros} onClear={() => chooseMacros(emptyMacros)} />
      <MacroProportionBar proteinG={macros.protein_g ?? 0} carbsG={macros.carbs_g ?? 0} fatG={macros.fat_g ?? 0} height={6} gap={2} />
      <ValueStrip editor={editor} entries={rows.map(([field, label, color]) => ({
        field, label, color, value: macros[field], unit: 'g',
        onChange: value => setMacroDraft({ ...macros, [field]: value }),
      }))} />
    </View>
  );
}

const styles = StyleSheet.create({
  body: { gap: 8 },
  hero: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10, minHeight: 60 },
  unit: { ...fontFace('semibold'), fontSize: 16, color: colors.muted },
  calculation: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 },
  math: { gap: 6, paddingBottom: 12 },
  note: { ...fontFace(), fontSize: 14, lineHeight: 21, color: colors.muted },
  result: { ...fontFace('bold'), fontSize: 15, color: colors.ink },
  notice: { ...fontFace(), fontSize: 14, lineHeight: 20, color: colors.warning },
  macroLabel: { marginTop: 16, marginBottom: 4 },
});
