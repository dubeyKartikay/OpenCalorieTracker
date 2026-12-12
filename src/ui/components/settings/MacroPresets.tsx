import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { MIN_TOUCH_TARGET } from '../../tokens';
import { MACRO_PRESETS, type MacroPreset } from './settingsMath';
import { BarePill } from './shared';

export function MacroPresets({ selected, empty, disabled = false, hasTarget = true, onSelect, onClear }: {
  selected: MacroPreset | null;
  empty: boolean;
  disabled?: boolean;
  hasTarget?: boolean;
  onSelect: (preset: MacroPreset) => void;
  onClear: () => void;
}) {
  const { fontScale } = useWindowDimensions();
  const pill = { minWidth: 94 * fontScale, flexBasis: '30%' as const, minHeight: MIN_TOUCH_TARGET };
  return (
    <View style={styles.grid} accessibilityRole="radiogroup" accessibilityLabel="Macro preset">
      {MACRO_PRESETS.map(preset => (
        <BarePill key={preset.id} label={preset.label} compact flex style={pill}
          selected={selected?.id === preset.id} accessibilityRole="radio"
          accessibilityLabel={`${preset.label} macro preset (${preset.proteinPct}% protein, ${preset.carbsPct}% carbs, ${preset.fatPct}% fat)`}
          disabled={disabled || !hasTarget} onPress={() => onSelect(preset)} />
      ))}
      <BarePill label="None" compact flex style={pill} selected={empty} accessibilityRole="radio"
        accessibilityLabel="No macro targets" disabled={disabled} onPress={onClear} />
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 10 },
});
