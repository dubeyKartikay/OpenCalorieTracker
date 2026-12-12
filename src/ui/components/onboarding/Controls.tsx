import { useCallback, useRef, useState, type ComponentRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import Animated, { Easing, FadeInUp, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';
import { hapticSelection } from '../../haptics';
import { colors, fontFace, MIN_TOUCH_TARGET } from '../../tokens';
import { NumericEditor } from '../doop/InlineKeypad';
import { computeScrollTargetAboveKeyboard } from '../keyboardScrollMath';
import { activityLevels, parseEntry, type NumericField } from './setup';
import { DoopIcon } from '../DoopIcons';
import { DottedValue, number } from '../primitives';
import { BarePill, DimLabel } from '../settings/shared';

export function Choices<T extends string | number>({ label, options, value, onChange }: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T | null;
  onChange: (value: T) => void;
}) {
  return (
    <View style={styles.group}>
      <DimLabel>{label}</DimLabel>
      <View style={styles.options} accessibilityRole="radiogroup" accessibilityLabel={label}>
        {options.map(option => (
          <BarePill key={option.value} accessibilityRole="radio" label={option.label}
            selected={value === option.value} filled style={styles.pill}
            onPress={() => onChange(option.value)} />
        ))}
      </View>
    </View>
  );
}

const tipEntrance = FadeInUp.duration(200).withInitialValues({ transform: [{ translateY: -8 }] });

export function ActivityPicker({ value, onChange }: { value: number | null; onChange: (factor: number) => void }) {
  const level = activityLevels.find(item => item.value === value);
  const reducedMotion = useReducedMotion();
  const height = useSharedValue(0);
  const style = useAnimatedStyle(() => ({ height: height.value }));
  return (
    <View>
      <Choices label="Activity" options={activityLevels} value={value} onChange={onChange} />
      <Animated.View style={[styles.clip, style]}>
        {level && <View style={styles.measure} onLayout={({ nativeEvent: { layout } }) => {
          height.set(reducedMotion ? layout.height : withTiming(layout.height, { duration: 220, easing: Easing.out(Easing.cubic) }));
        }}>
          <Animated.View key={level.label} entering={tipEntrance} style={styles.tip}>
            <Text accessibilityLiveRegion="polite" style={styles.example}>{level.example}</Text>
          </Animated.View>
        </View>}
      </Animated.View>
    </View>
  );
}

interface Entry {
  field: NumericField;
  label: string;
  unit: string;
  value: number | null;
  color?: string;
  onChange: (value: number | null) => void;
}

export function useSetupEditor() {
  const [active, setActive] = useState<NumericField | null>(null);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const scrollY = useRef(0);
  const { height } = useWindowDimensions();
  const attachScroll = useCallback((node: ComponentRef<typeof ScrollView> | null) => {
    scrollRef.current = node;
    scrollY.current = 0;
  }, []);
  const close = useCallback(() => setActive(null), []);

  function reveal(node: ComponentRef<typeof View>) {
    const scroll = scrollRef.current;
    scroll?.getNativeScrollRef()?.measureInWindow((_x, top, _w, viewport) => {
      node.measureInWindow((_nx, nodeTop, _nw, nodeHeight) => {
        if (!nodeHeight || scroll !== scrollRef.current) return;
        const y = computeScrollTargetAboveKeyboard({
          currentScrollY: scrollY.current, scrollViewTop: top, scrollViewHeight: viewport,
          nodeTop, nodeHeight, windowHeight: height, keyboardHeight: 0, topMargin: 80, bottomMargin: 10,
        });
        if (y !== null) scroll.scrollTo({ y, animated: true });
      });
    });
  }

  return {
    active, attachScroll, reveal, close,
    trackScroll(y: number) { scrollY.current = y; },
    toggle(field: NumericField) {
      hapticSelection();
      setActive(current => current === field ? null : field);
    },
  };
}

export type SetupEditor = ReturnType<typeof useSetupEditor>;

export function InlineEntry({ entry, editor }: { entry: Entry; editor: SetupEditor }) {
  const { field, value, unit, onChange } = entry;
  const integer = field === 'ageYears' || field === 'energy';
  // Keep transient text like "72." separate from the live numeric value.
  const [draft, setDraft] = useState(() => value === null ? '' : String(Number(value.toFixed(integer ? 0 : 1))));
  const ref = useRef<ComponentRef<typeof View>>(null);
  const change = (raw: string) => {
    setDraft(raw);
    onChange(parseEntry(field, raw));
  };
  const invalid = draft !== '' && parseEntry(field, draft) === null;
  return (
    <View ref={ref} style={styles.band} onLayout={() => {
      if (ref.current) editor.reveal(ref.current);
    }}>
      <NumericEditor autoSave value={draft} unit={unit} allowEmpty allowDecimal={!integer}
        maxDecimals={integer ? 0 : 1} maxLength={field === 'ageYears' ? 3 : 8}
        onChange={change} onClear={() => change('')} onCancel={editor.close}
        clearLabel="Clear" cancelLabel="Close keypad"
        hint={invalid ? field === 'ageYears' ? '18–120 years' : 'Enter a positive value' : undefined} />
    </View>
  );
}

export function ValueStrip({ entries, editor }: { entries: Entry[]; editor: SetupEditor }) {
  const selected = entries.find(entry => entry.field === editor.active);
  const { fontScale } = useWindowDimensions();
  return (
    <View>
      <View style={styles.strip}>
        {entries.map(({ field, label, color, value, unit }) => {
          const active = editor.active === field;
          return (
            <Pressable key={field} accessibilityRole="button" accessibilityState={{ expanded: active }}
              accessibilityLabel={`Edit ${label}, ${value === null ? 'unset' : number(value, 1) + ' ' + unit}`}
              onPress={() => editor.toggle(field)}
              style={({ pressed }) => [styles.field, { minWidth: (color ? 70 : 84) * fontScale }, pressed && styles.pressed]}>
              <View style={styles.fieldLabel}>
                {color && <View style={[styles.dot, { backgroundColor: color }]} />}
                <Text style={[styles.label, active && styles.active]}>{label}</Text>
              </View>
              <DottedValue active={active} value={number(value, 1)} unit={unit} size={color ? 16 : 19} />
            </Pressable>
          );
        })}
      </View>
      {selected && <InlineEntry key={selected.field} entry={selected} editor={editor} />}
    </View>
  );
}

export function AdultConfirmation({ checked, onChange }: { checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked }} aria-checked={checked}
      accessibilityLabel="I'm 18 or older" style={styles.confirm}
      onPress={() => { hapticSelection(); onChange(!checked); }}>
      <View style={[styles.box, checked && styles.checked]}>
        {checked && <DoopIcon name="check" size={16} color={colors.onAccent} />}
      </View>
      <Text style={styles.confirmText}>I’m 18 or older</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  group: { gap: 10 },
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  pill: { flexGrow: 1, minHeight: MIN_TOUCH_TARGET, paddingHorizontal: 12 },
  clip: { overflow: 'hidden' },
  measure: { position: 'absolute', top: 0, left: 0, right: 0, paddingTop: 10 },
  tip: { backgroundColor: colors.surface, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12 },
  example: { ...fontFace(), fontSize: 14, lineHeight: 21, color: colors.ink },
  strip: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  field: { flexGrow: 1, flexBasis: 0, gap: 6, paddingVertical: 8, minHeight: MIN_TOUCH_TARGET },
  fieldLabel: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  label: { ...fontFace('bold'), color: colors.muted, fontSize: 12, letterSpacing: 0.5, textTransform: 'uppercase' },
  active: { color: colors.accent },
  pressed: { opacity: 0.68 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  band: {
    marginTop: 10, paddingVertical: 12, borderTopWidth: 1, borderBottomWidth: 1, borderColor: colors.hairline,
  },
  confirm: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 10, minHeight: 52 },
  confirmText: { ...fontFace('semibold'), color: colors.ink, fontSize: 16, flexShrink: 1 },
  box: { width: 22, height: 22, borderRadius: 7, borderWidth: 1.5, borderColor: colors.muted, alignItems: 'center', justifyContent: 'center' },
  checked: { backgroundColor: colors.accent, borderColor: colors.accent },
});
