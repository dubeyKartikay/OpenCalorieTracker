import { Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Circle, Path } from 'react-native-svg';
import { hapticSelection } from '../../haptics';
import { colors, fontFace } from '../../tokens';
import { DoopIcon } from '../DoopIcons';
import { goals, type Mode } from './setup';

function Trend({ mode, color }: { mode: Mode; color: string }) {
  if (mode === 'observe') return <DoopIcon name="plate" size={26} color={color} />;
  const end = mode === 'lose' ? 25 : mode === 'gain' ? 5 : 15;
  const path = {
    lose: 'M3 5 L15 14 L25 11 L42 25',
    maintain: 'M3 15 L15 12 L27 17 L42 15',
    gain: 'M3 25 L15 16 L25 19 L42 5',
  }[mode];
  return (
    <Svg width={48} height={30} viewBox="0 0 48 30">
      <Path d={path} fill="none" stroke={color} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />
      <Circle cx={42} cy={end} r={4} fill={color} />
    </Svg>
  );
}

export function GoalPicker({ mode, choose }: { mode: Mode | null; choose: (value: Mode) => void }) {
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Your goal">
      {(Object.keys(goals) as Mode[]).map(key => {
        const selected = mode === key;
        return (
          <Pressable key={key} accessibilityRole="radio" accessibilityLabel={goals[key]}
            accessibilityState={{ checked: selected }} aria-checked={selected}
            onPress={() => { hapticSelection(); choose(key); }}
            style={({ pressed }) => [styles.row, pressed && { opacity: 0.68 }]}>
            <View style={styles.trend}>
              <Trend mode={key} color={selected ? colors.accent : colors.muted} />
            </View>
            <Text style={[styles.label, selected && styles.active]}>{goals[key]}</Text>
            <View style={[styles.radio, selected && styles.selected]}>
              {selected && <DoopIcon name="check" size={16} color={colors.onAccent} />}
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row', alignItems: 'center', minHeight: 72, gap: 16, paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: colors.hairline,
  },
  trend: { width: 48, alignItems: 'center' },
  label: { flex: 1, ...fontFace('bold'), fontSize: 18, letterSpacing: -0.35, color: colors.ink },
  active: { color: colors.accent },
  radio: { width: 24, height: 24, borderRadius: 12, borderWidth: 1.5, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  selected: { backgroundColor: colors.accent, borderColor: colors.accent },
});
