import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { hapticSelection } from '../../haptics';
import { colors, fontFace, useLayoutClass } from '../../tokens';
import { DoopIcon } from '../DoopIcons';
import { useKeyboardHeight } from '../primitives';
import { SETTINGS_DOCK_ITEMS, type SettingsSection } from './settingsMath';

export interface BottomThumbDockProps {
  active: SettingsSection;
  onSelect: (section: SettingsSection) => void;
}

/** 5-stop full-width bottom thumb dock for Doop's Settings console. */
export function BottomThumbDock({ active, onSelect }: BottomThumbDockProps) {
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardHeight();
  const { isExpanded } = useLayoutClass();

  if (keyboardHeight > 0) return null;

  const bottomPad = Math.max(10, insets.bottom);
  const maxWidth = isExpanded ? 760 : 540;

  return (
    <View
      accessibilityRole="tablist"
      style={[styles.dock, { paddingBottom: bottomPad }]}
    >
      <View style={[styles.inner, { maxWidth }]}>
        {SETTINGS_DOCK_ITEMS.map(item => {
          const isActive = item.id === active;
          return (
            <Pressable
              key={item.id}
              accessibilityRole="tab"
              accessibilityLabel={item.label}
              accessibilityState={{ selected: isActive }}
              aria-selected={isActive}
              onPress={() => {
                if (!isActive) hapticSelection();
                onSelect(item.id);
              }}
              style={({ pressed }) => [styles.tab, pressed && styles.tabPressed]}
            >
              <View style={[styles.activeBar, isActive && styles.activeBarOn]} />
              <DoopIcon
                name={item.icon}
                size={21}
                color={isActive ? colors.accent : colors.muted}
                strokeWidth={isActive ? 1.9 : 1.65}
              />
              <Text
                numberOfLines={1}
                style={[styles.label, isActive ? styles.labelActive : styles.labelIdle]}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  dock: {
    width: '100%',
    backgroundColor: colors.dock,
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
    paddingHorizontal: 6,
  },
  inner: {
    width: '100%',
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  tab: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: 9,
    paddingBottom: 3,
    gap: 4,
    minHeight: 54,
    position: 'relative',
  },
  tabPressed: {
    opacity: 0.72,
  },
  activeBar: {
    position: 'absolute',
    top: -1,
    left: 14,
    right: 14,
    height: 2,
    borderRadius: 2,
    backgroundColor: 'transparent',
  },
  activeBarOn: {
    backgroundColor: colors.accent,
  },
  label: {
    ...fontFace('bold'),
    fontSize: 11.5,
    letterSpacing: 0.1,
  },
  labelActive: {
    color: colors.accent,
  },
  labelIdle: {
    color: colors.muted,
    opacity: 0.65,
  },
});
