import type { PropsWithChildren, ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { hapticSelection } from '../../haptics';
import { colors, fontFace, radius, tabularNums } from '../../tokens';
import { DoopIcon, type DoopIconName } from '../DoopIcons';

/** Dim uppercase instrument subheading (matches mockup `.d-dim`). */
export function DimLabel({ children, style }: PropsWithChildren<{ style?: StyleProp<ViewStyle> }>) {
  return (
    <View style={style}>
      <Text style={styles.dimLabel}>{children}</Text>
    </View>
  );
}

/** Quiet 1px horizontal divider sitting directly on `colors.ground`. */
export function Hairline({ marginVertical = 14 }: { marginVertical?: number }) {
  return <View style={[styles.hairline, { marginVertical }]} />;
}

export interface BarePillProps {
  label: string;
  selected?: boolean | undefined;
  filled?: boolean | undefined;
  danger?: boolean | undefined;
  disabled?: boolean | undefined;
  icon?: DoopIconName | undefined;
  trailingIcon?: DoopIconName | undefined;
  flex?: boolean | undefined;
  compact?: boolean | undefined;
  accessibilityLabel?: string | undefined;
  accessibilityRole?: 'button' | 'radio' | 'tab' | undefined;
  onPress: () => void;
  style?: StyleProp<ViewStyle> | undefined;
}

/** Hairline pill control with zero card chrome. */
export function BarePill({
  label,
  selected = false,
  filled = false,
  danger = false,
  disabled = false,
  icon,
  trailingIcon,
  flex = false,
  compact = false,
  accessibilityLabel,
  accessibilityRole = 'button',
  onPress,
  style,
}: BarePillProps) {
  const textColor = danger
    ? colors.danger
    : selected && filled
      ? colors.onAccent
      : selected
        ? colors.accent
        : colors.muted;
  return (
    <Pressable
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={
        accessibilityRole === 'radio'
          ? { checked: selected, disabled }
          : { selected, disabled }
      }
      {...(accessibilityRole === 'radio' ? { 'aria-checked': selected } : {})}
      {...(accessibilityRole === 'tab' ? { 'aria-selected': selected } : {})}
      disabled={disabled}
      onPress={() => {
        if (!selected) hapticSelection();
        onPress();
      }}
      style={({ pressed }) => [
        styles.pill,
        compact && styles.pillCompact,
        flex && styles.pillFlex,
        selected && !filled && styles.pillActive,
        selected && filled && styles.pillFilled,
        danger && styles.pillDanger,
        disabled && styles.disabled,
        pressed && styles.pressed,
        style,
      ]}
    >
      {icon ? <DoopIcon name={icon} size={compact ? 13 : 15} color={textColor} /> : null}
      <Text
        numberOfLines={1}
        style={[
          styles.pillText,
          compact && styles.pillTextCompact,
          { color: textColor },
          selected && (filled ? fontFace('extrabold') : fontFace('bold')),
        ]}
      >
        {label}
      </Text>
      {trailingIcon ? <DoopIcon name={trailingIcon} size={compact ? 13 : 14} color={textColor} /> : null}
    </Pressable>
  );
}

export interface NudgeButtonProps {
  icon?: DoopIconName | undefined;
  text?: string | undefined;
  color?: string | undefined;
  disabled?: boolean | undefined;
  accessibilityLabel: string;
  onPress: () => void;
}

/** Circular hairline micro-stepper / reorder button (expanded hitSlop for comfortable touch). */
export function NudgeButton({
  icon,
  text,
  color = colors.muted,
  disabled = false,
  accessibilityLabel,
  onPress,
}: NudgeButtonProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={6}
      onPress={() => {
        hapticSelection();
        onPress();
      }}
      style={({ pressed }) => [
        styles.nudge,
        disabled && styles.nudgeDisabled,
        pressed && !disabled && styles.nudgePressed,
      ]}
    >
      {icon ? (
        <DoopIcon name={icon} size={16} color={color} />
      ) : (
        <Text style={[styles.nudgeText, { color }]}>{text}</Text>
      )}
    </Pressable>
  );
}

export interface HardwareSwitchProps {
  value: boolean;
  disabled?: boolean | undefined;
  accessibilityLabel: string;
  onValueChange: (next: boolean) => void;
}

/** Compact hardware toggle switch matching the console aesthetic (no heavy native chrome). */
export function HardwareSwitch({
  value,
  disabled = false,
  accessibilityLabel,
  onValueChange,
}: HardwareSwitchProps) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: value, disabled }}
      aria-checked={value}
      aria-disabled={disabled}
      disabled={disabled}
      hitSlop={8}
      onPress={() => {
        hapticSelection();
        onValueChange(!value);
      }}
      style={({ pressed }) => [
        styles.switchTrack,
        value && styles.switchTrackOn,
        disabled && styles.disabled,
        pressed && !disabled && styles.pressed,
      ]}
    >
      <View style={[styles.switchThumb, value && styles.switchThumbOn]} />
    </Pressable>
  );
}

/** Full-width hairline-divided row sitting directly on `colors.ground`. */
export function FlatRow({
  children,
  last = false,
  style,
}: PropsWithChildren<{ last?: boolean | undefined; style?: StyleProp<ViewStyle> | undefined }>) {
  return <View style={[styles.flatRow, last && styles.flatRowLast, style]}>{children}</View>;
}

/** Full-width primary action button. */
export function ConsolePrimaryButton({
  label,
  disabled = false,
  onPress,
  trailing,
}: {
  label: string;
  disabled?: boolean | undefined;
  onPress: () => void;
  trailing?: ReactNode | undefined;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.primaryBtn,
        disabled && styles.primaryBtnDisabled,
        pressed && !disabled && styles.pressed,
      ]}
    >
      <Text style={[styles.primaryBtnLabel, disabled && styles.primaryBtnLabelDisabled]}>{label}</Text>
      {trailing}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  dimLabel: {
    ...fontFace('extrabold'),
    ...tabularNums,
    fontSize: 11.5,
    letterSpacing: 0.85,
    textTransform: 'uppercase',
    color: colors.muted,
    opacity: 0.78,
  },
  hairline: {
    height: 1,
    backgroundColor: colors.hairline,
    width: '100%',
  },
  pill: {
    minHeight: 42,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: 'transparent',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  pillCompact: {
    minHeight: 36,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  pillFlex: {
    flex: 1,
    paddingHorizontal: 6,
  },
  pillActive: {
    borderColor: colors.accent,
    backgroundColor: 'rgba(122,162,247,0.12)',
  },
  pillFilled: {
    borderColor: colors.accent,
    backgroundColor: colors.accent,
  },
  pillDanger: {
    borderColor: 'rgba(247,118,142,0.45)',
  },
  pillText: {
    ...fontFace('semibold'),
    ...tabularNums,
    fontSize: 13.5,
  },
  pillTextCompact: {
    fontSize: 12.5,
  },
  nudge: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: 'transparent',
    alignItems: 'center',
    justifyContent: 'center',
  },
  nudgeDisabled: {
    opacity: 0.25,
  },
  nudgePressed: {
    borderColor: colors.accent,
    opacity: 0.8,
  },
  nudgeText: {
    ...fontFace('bold'),
    fontSize: 18,
    lineHeight: 20,
  },
  switchTrack: {
    width: 48,
    height: 28,
    borderRadius: radius.full,
    backgroundColor: colors.track,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 2,
    justifyContent: 'center',
  },
  switchTrackOn: {
    backgroundColor: 'rgba(122,162,247,0.22)',
    borderColor: colors.accent,
  },
  switchThumb: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: colors.muted,
    transform: [{ translateX: 0 }],
  },
  switchThumbOn: {
    backgroundColor: colors.accent,
    transform: [{ translateX: 20 }],
  },
  flatRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    minHeight: 50,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.hairline,
  },
  flatRowLast: {
    borderBottomWidth: 0,
  },
  primaryBtn: {
    width: '100%',
    minHeight: 50,
    borderRadius: radius.r12,
    backgroundColor: colors.accent,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
  primaryBtnDisabled: {
    backgroundColor: colors.raised,
  },
  primaryBtnLabel: {
    ...fontFace('extrabold'),
    fontSize: 15,
    color: colors.onAccent,
  },
  primaryBtnLabelDisabled: {
    color: colors.muted,
    opacity: 0.65,
  },
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.72,
  },
});
