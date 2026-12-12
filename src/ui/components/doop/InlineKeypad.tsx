import { useEffect, useState } from 'react';
import { Animated, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import {
  colors,
  fontFace,
  fontSize,
  fontWeight,
  MIN_TOUCH_TARGET,
  radius,
  spacing,
  tabularNums,
} from '../../tokens';

import { DoopIcon } from '../DoopIcons';
import { applyKeypadKey, deviceDecimal, formatDraftNumber } from '../../format';
import { hapticLight, hapticSelection } from '../../haptics';

export { applyKeypadKey };

const BACKSPACE = '⌫';
const DECIMAL = '.';

export interface LibV2UnitRailProps {
  units: string[];
  selectedUnit?: string | undefined;
  onSelectUnit: (unit: string) => void;
  onAddUnit?: (() => void) | undefined;
  addUnitActive?: boolean | undefined;
  disabled?: boolean | undefined;
}

/** Horizontal pill rail for switching the unit a keypad edits. */
export function LibV2UnitRail({ units, selectedUnit, onSelectUnit, onAddUnit, addUnitActive = false, disabled = false }: LibV2UnitRailProps) {
  return (
    <View style={styles.unitRailRow}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        style={styles.unitRail}
        contentContainerStyle={styles.unitRailContent}
      >
        {units.map(unit => {
          const selected = !addUnitActive && unit === selectedUnit;
          return (
            <Pressable
              key={unit}
              disabled={disabled}
              accessibilityRole="button"
              accessibilityLabel={`Use ${unit}`}
              accessibilityState={{ selected, disabled }}
              onPress={() => {
                hapticSelection();
                onSelectUnit(unit);
              }}
              style={({ pressed }) => [
                styles.unitPill,
                selected && styles.unitPillSelected,
                disabled && { opacity: 0.45 },
                pressed && styles.pressed,
              ]}
            >
              <Text style={[styles.unitPillLabel, selected && styles.unitPillLabelSelected]}>
                {unit}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
      {onAddUnit && (
        <Pressable
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={addUnitActive ? 'Close custom unit form' : 'Add custom unit'}
          accessibilityState={{ expanded: addUnitActive, selected: addUnitActive, disabled }}
          onPress={() => {
            hapticSelection();
            onAddUnit();
          }}
          style={({ pressed }) => [
            styles.addUnit,
            addUnitActive && styles.addUnitActive,
            disabled && { opacity: 0.45 },
            pressed && styles.pressed,
          ]}
        >
          <DoopIcon name="plus" size={14} color={addUnitActive ? colors.accent : colors.muted} />
        </Pressable>
      )}
    </View>
  );
}

export interface InlineKeypadProps {
  value: string;
  onChange: (next: string) => void;
  units?: string[] | undefined;
  selectedUnit?: string | undefined;
  onSelectUnit?: ((unit: string) => void) | undefined;
  onAddUnit?: (() => void) | undefined;
  onDone?: (() => void) | undefined;
  doneLabel?: string | undefined;
  doneDisabled?: boolean | undefined;
  maxDecimals?: number | undefined;
  allowDecimal?: boolean | undefined;
  /** Optional character cap for numeric input (e.g. 5 for ml). */
  maxLength?: number | undefined;
  /** When true, backspacing the final digit returns `''` instead of `'0'`. */
  allowEmpty?: boolean | undefined;
  /** Preserve leading zeros as a literal digit string (e.g. barcodes). */
  digitString?: boolean | undefined;
  /** Hide the numeric readout when the surrounding panel already shows it. */
  showReadout?: boolean | undefined;
  /** Drop the card chrome so the keypad can sit inside another card. */
  bare?: boolean | undefined;
  disabled?: boolean | undefined;
  style?: StyleProp<ViewStyle> | undefined;
}

const KEYPAD_ROWS: readonly (readonly string[])[] = [
  ['1', '2', '3', BACKSPACE],
  ['4', '5', '6', DECIMAL],
  ['7', '8', '9', '0'],
];

function clampDecimals(value: string, maxDecimals: number | undefined): string {
  if (maxDecimals == null || maxDecimals < 0) return value;
  const dot = value.indexOf('.');
  if (dot < 0) return value;
  const decimals = value.slice(dot + 1);
  if (decimals.length <= maxDecimals) return value;
  return value.slice(0, dot + 1 + maxDecimals);
}

function BlinkingCaret() {
  const reducedMotion = Boolean(useReducedMotion());
  const caretOpacity = useState(() => new Animated.Value(1))[0];
  useEffect(() => {
    if (reducedMotion) {
      caretOpacity.setValue(1);
      return;
    }
    const blink = Animated.loop(
      Animated.sequence([
        Animated.delay(550),
        Animated.timing(caretOpacity, { toValue: 0.12, duration: 0, useNativeDriver: true }),
        Animated.delay(500),
        Animated.timing(caretOpacity, { toValue: 1, duration: 0, useNativeDriver: true }),
      ]),
    );
    blink.start();
    return () => blink.stop();
  }, [caretOpacity, reducedMotion]);

  return <Animated.View style={[styles.caret, { opacity: caretOpacity }]} />;
}

/** Doop "LibV2" numeric keypad with an optional unit rail and done action. */
export function InlineKeypad({
  value,
  onChange,
  units,
  selectedUnit,
  onSelectUnit,
  onAddUnit,
  onDone,
  doneLabel,
  doneDisabled = false,
  maxDecimals,
  allowDecimal,
  maxLength,
  allowEmpty = false,
  digitString = false,
  showReadout,
  bare,
  disabled = false,
  style,
}: InlineKeypadProps) {
  const decimalLimit = maxDecimals != null && maxDecimals >= 0 ? maxDecimals : undefined;
  const acceptsDecimal = !digitString && allowDecimal !== false && (decimalLimit == null || decimalLimit > 0);
  const readoutVisible = showReadout !== false;
  const display = digitString ? (value || '—') : formatDraftNumber(value);
  const readoutLabel = selectedUnit ? `${display} ${selectedUnit}` : display;

  const handleKey = (key: string) => {
    if (key === DECIMAL && !acceptsDecimal) return;
    const raw = clampDecimals(applyKeypadKey(value, key, acceptsDecimal, allowEmpty, digitString), decimalLimit);
    if (maxLength != null && raw.length > maxLength && key !== BACKSPACE) return;
    hapticSelection();
    onChange(raw);
  };

  return (
    <View style={bare === true ? [styles.cardBare, style] : [styles.card, style]}>
      {(readoutVisible || onDone != null || onSelectUnit != null) && (
        <View style={styles.readoutRow}>
          {readoutVisible ? (
            <View style={[styles.readoutValue, !(units != null && units.length > 0 && onSelectUnit != null) && styles.readoutValueGrow]}>
              <Text
                accessibilityLabel={readoutLabel}
                accessibilityLiveRegion="polite"
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.6}
                style={styles.readoutNumber}
              >
                {display}
              </Text>
              <BlinkingCaret />
              {selectedUnit && !onSelectUnit ? <Text style={styles.readoutUnit}>{selectedUnit}</Text> : null}
            </View>
          ) : (
            <View style={styles.readoutSpacer} />
          )}
          {units != null && units.length > 0 && onSelectUnit != null && <LibV2UnitRail units={units} selectedUnit={selectedUnit} onSelectUnit={onSelectUnit} onAddUnit={onAddUnit} disabled={disabled} />}
          {onDone != null ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={doneLabel ?? 'Done'}
              accessibilityState={{ disabled: disabled || doneDisabled }}
              disabled={disabled || doneDisabled}
              onPress={() => {
                hapticLight();
                onDone();
              }}
              style={({ pressed }) => [styles.doneButton, (disabled || doneDisabled) && styles.doneButtonDisabled, pressed && styles.pressed]}
            >
              <Text style={styles.doneLabel}>{doneLabel ?? 'Done'}</Text>
            </Pressable>
          ) : null}
        </View>
      )}

      <View style={styles.grid}>
        {KEYPAD_ROWS.map((row, rowIndex) => (
          <View key={`row-${rowIndex}`} style={styles.gridRow}>
            {row.map(key => {
              const decimalDisabled = key === DECIMAL && !acceptsDecimal;
              const keyDisabled = disabled || decimalDisabled;
              const muted = key === BACKSPACE;
              return (
                <Pressable
                  key={key}
                  disabled={keyDisabled}
                  accessibilityRole="button"
                  accessibilityState={keyDisabled ? { disabled: true } : undefined}
                  accessibilityLabel={
                    key === BACKSPACE ? 'Delete last digit' : key === DECIMAL ? (deviceDecimal === ',' ? 'Decimal comma' : 'Decimal point') : key
                  }
                  onPress={() => handleKey(key)}
                  style={({ pressed }) => [styles.key, keyDisabled && styles.keyDisabled, pressed && styles.pressed]}
                >
                  {muted ? <DoopIcon name="backspace" size={18} color={colors.muted} /> : <Text style={[styles.keyLabel, keyDisabled && styles.keyLabelMuted]}>{key === DECIMAL ? deviceDecimal : key}</Text>}
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>
    </View>
  );
}

export interface NumericEditorProps {
  value: string;
  onChange: (next: string) => void;
  /** Muted readout shown when `value` is empty (defaults to `'0'`). */
  placeholder?: string | undefined;
  unit?: string | undefined;
  units?: string[] | undefined;
  selectedUnit?: string | undefined;
  onSelectUnit?: ((unit: string) => void) | undefined;
  onAddUnit?: (() => void) | undefined;
  addUnitActive?: boolean | undefined;
  /** Inline custom-unit editor shown in place of the keypad when `addUnitActive` is true. */
  unitEditor?: React.ReactNode | undefined;
  onConfirm?: (() => void) | undefined;
  onCancel: () => void;
  onClear?: (() => void) | undefined;
  /** When true, edits apply live on every keypress — hides the confirm checkmark and shows a single Done/dismiss action. */
  autoSave?: boolean | undefined;
  disabled?: boolean | undefined;
  confirmDisabled?: boolean | undefined;
  confirmLabel?: string | undefined;
  cancelLabel?: string | undefined;
  clearLabel?: string | undefined;
  headerRight?: React.ReactNode | undefined;
  hint?: string | undefined;
  allowDecimal?: boolean | undefined;
  maxDecimals?: number | undefined;
  maxLength?: number | undefined;
  allowEmpty?: boolean | undefined;
  style?: StyleProp<ViewStyle> | undefined;
}

/**
 * Shared inline numeric editor shell: readout with accent caret, confirm/cancel icon
 * buttons, optional unit rail or trailing switch, and the bare 3x4 InlineKeypad grid.
 */
export function NumericEditor({
  value,
  onChange,
  placeholder,
  unit,
  units,
  selectedUnit,
  onSelectUnit,
  onAddUnit,
  addUnitActive = false,
  unitEditor,
  onConfirm,
  onCancel,
  onClear,
  autoSave = false,
  disabled = false,
  confirmDisabled = false,
  confirmLabel = 'Confirm value',
  cancelLabel = 'Cancel',
  clearLabel = 'Clear',
  headerRight,
  hint,
  allowDecimal = true,
  maxDecimals,
  maxLength,
  allowEmpty = true,
  style,
}: NumericEditorProps) {
  const display = value === '' && placeholder ? placeholder : formatDraftNumber(value);
  const shownUnit = selectedUnit ?? unit;
  const showingUnitEditor = Boolean(addUnitActive && unitEditor);
  return (
    <View style={[styles.editorRoot, style]}>
      {!showingUnitEditor ? (
        <View style={styles.editorRow}>
          <View style={styles.editorReadout}>
            <Text
              accessibilityLiveRegion="polite"
              accessibilityLabel={shownUnit ? `${display} ${shownUnit}` : display}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.65}
              style={[styles.editorValue, value === '' && styles.editorPlaceholder]}
            >
              {display}
            </Text>
            <View style={styles.editorCaret} />
            {shownUnit && !onSelectUnit ? <Text style={styles.editorUnit}>{shownUnit}</Text> : null}
          </View>
          {headerRight}
          {!autoSave && onConfirm ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={confirmLabel}
              accessibilityState={{ disabled: disabled || confirmDisabled }}
              disabled={disabled || confirmDisabled}
              onPress={() => {
                hapticLight();
                onConfirm();
              }}
              style={({ pressed }) => [
                styles.editorBtn,
                styles.editorConfirmBtn,
                (disabled || confirmDisabled) && styles.doneButtonDisabled,
                pressed && styles.pressed,
              ]}
            >
              <DoopIcon name="check" size={18} color={colors.onAccent} />
            </Pressable>
          ) : null}
          <Pressable
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel={autoSave ? (cancelLabel === 'Cancel' ? 'Close keypad' : cancelLabel) : cancelLabel}
            accessibilityState={{ disabled }}
            onPress={() => {
              hapticSelection();
              onCancel();
            }}
            style={({ pressed }) => [styles.editorBtn, disabled && styles.doneButtonDisabled, pressed && styles.pressed]}
          >
            <DoopIcon name={autoSave ? 'chevronDown' : 'close'} size={16} color={colors.muted} />
          </Pressable>
        </View>
      ) : null}
      {units != null && units.length > 0 && onSelectUnit != null ? (
        <LibV2UnitRail
          units={units}
          selectedUnit={selectedUnit}
          onSelectUnit={onSelectUnit}
          onAddUnit={onAddUnit}
          addUnitActive={showingUnitEditor}
          disabled={disabled}
        />
      ) : null}
      {showingUnitEditor ? (
        <View style={styles.editorKeypadWrap}>{unitEditor}</View>
      ) : (
        <View style={styles.editorKeypadWrap}>
          <InlineKeypad
            bare
            showReadout={false}
            disabled={disabled}
            value={value}
            onChange={onChange}
            allowDecimal={allowDecimal}
            maxDecimals={maxDecimals}
            maxLength={maxLength}
            allowEmpty={allowEmpty}
          />
        </View>
      )}
      {!showingUnitEditor && (hint || onClear) ? (
        <View style={styles.editorFooter}>
          {hint ? <Text style={styles.editorHint}>{hint}</Text> : <View style={{ flex: 1 }} />}
          {onClear ? (
            <Pressable disabled={disabled} accessibilityRole="button" accessibilityLabel={clearLabel} accessibilityState={{ disabled }} onPress={onClear} style={[styles.editorClearBtn, disabled && styles.doneButtonDisabled]}>
              <Text style={styles.editorClearText}>{clearLabel}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** Doop design-system alias. */
export const LibV2Keypad = InlineKeypad;
export type LibV2KeypadProps = InlineKeypadProps;

const styles = StyleSheet.create({
  caret: { width: 2, height: 26, borderRadius: 1, backgroundColor: colors.accent },
  addUnit: { width: 40, height: 40, flexShrink: 0, borderWidth: 1, borderStyle: 'dashed', borderColor: colors.border, borderRadius: 999, alignItems: 'center', justifyContent: 'center' },
  addUnitActive: { borderStyle: 'solid', borderColor: colors.accent, backgroundColor: 'rgba(122,162,247,0.16)' },
  card: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.hairline,
    borderRadius: radius.r20,
    padding: spacing.s12,
    gap: spacing.s12,
  },
  cardBare: {
    gap: 6,
  },
  readoutRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.s8,
    minHeight: MIN_TOUCH_TARGET,
  },
  readoutValue: {
    flexShrink: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.s6,
    minWidth: 0,
  },
  readoutValueGrow: { flex: 1 },
  readoutSpacer: { flex: 1 },
  readoutNumber: {
    color: colors.ink,
    fontSize: fontSize.t32,
    ...fontFace('bold'),
    fontVariant: [...tabularNums.fontVariant],
  },
  readoutUnit: {
    color: colors.muted,
    fontSize: fontSize.t11,
    ...fontFace('semibold'),
    fontVariant: [...tabularNums.fontVariant],
  },
  doneButton: {
    minHeight: MIN_TOUCH_TARGET,
    minWidth: MIN_TOUCH_TARGET,
    paddingHorizontal: spacing.s16,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  doneButtonDisabled: { opacity: 0.4 },
  doneLabel: {
    color: colors.onAccent,
    fontSize: fontSize.t13,
    fontWeight: fontWeight.bold,
  },
  unitRailRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 },
  unitRail: { flex: 1, minWidth: 0 },
  unitRailContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingRight: 0,
  },
  unitPill: {
    height: 40,
    minWidth: 34,
    paddingHorizontal: 8,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.ground,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unitPillSelected: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  unitPillLabel: {
    color: colors.muted,
    fontSize: fontSize.t11,
    ...fontFace('semibold'),
    fontVariant: [...tabularNums.fontVariant],
  },
  unitPillLabelSelected: {
    color: colors.onAccent,
    fontWeight: fontWeight.bold,
  },
  grid: { gap: 4 },
  gridRow: { flexDirection: 'row', gap: 4 },
  key: {
    flex: 1,
    height: 40,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keyDisabled: { opacity: 0.3 },
  keyLabel: {
    color: colors.ink,
    fontSize: fontSize.t16,
    ...fontFace('semibold'),
    fontVariant: [...tabularNums.fontVariant],
  },
  keyLabelMuted: { color: colors.muted },
  pressed: { opacity: 0.65 },
  editorRoot: { gap: 10 },
  editorRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  editorReadout: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'baseline', gap: 4 },
  editorValue: { ...fontFace('extrabold'), ...tabularNums, fontSize: 30, lineHeight: 36, letterSpacing: -0.6, color: colors.ink },
  editorPlaceholder: { color: colors.muted },
  editorCaret: { width: 2, height: 24, borderRadius: 1, backgroundColor: colors.accent, alignSelf: 'center' },
  editorUnit: { ...fontFace('medium'), fontSize: 13, color: colors.muted, marginLeft: 2 },
  editorBtn: { width: 40, height: 40, borderRadius: radius.r12, borderWidth: 1, borderColor: colors.hairline, alignItems: 'center', justifyContent: 'center' },
  editorConfirmBtn: { backgroundColor: colors.accent, borderColor: colors.accent },
  editorKeypadWrap: { paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.hairline },
  editorFooter: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  editorHint: { ...fontFace('medium'), fontSize: fontSize.t11, color: colors.muted, flex: 1 },
  editorClearBtn: { minHeight: 36, paddingHorizontal: 8, justifyContent: 'center' },
  editorClearText: { ...fontFace('semibold'), fontSize: fontSize.t12, color: colors.muted },
});
