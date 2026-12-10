import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useRef, useState, type ComponentRef } from 'react';
import { BackHandler, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { usePreferences, useTodayDiary } from '../src/app/AppRuntimeContext';
import { BackHeader, ErrorMessage, goBackOrReplace, useKeyboardHeight } from '../src/ui/components/primitives';
import {
  AISection,
  BottomThumbDock,
  DataSection,
  PacksSection,
  resolveSettingsSection,
  SETTINGS_DOCK_ITEMS,
  TargetsSection,
  UnitsSection,
  type SettingsSection,
} from '../src/ui/components/settings';
import { colors, fontFace, fontSize, SCREEN_GUTTER, spacing, useLayoutClass } from '../src/ui/tokens';

export default function Settings() {
  const params = useLocalSearchParams<{ section?: string }>();
  const initialSection = resolveSettingsSection(params.section);
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [lastSectionParam, setLastSectionParam] = useState(params.section);
  const [rulerDragging, setRulerDragging] = useState(false);

  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const today = useTodayDiary();
  const preferences = usePreferences();
  const keyboardHeight = useKeyboardHeight();
  const { isExpanded } = useLayoutClass();

  if (params.section !== lastSectionParam) {
    setLastSectionParam(params.section);
    setSection(resolveSettingsSection(params.section));
  }

  useFocusEffect(
    useCallback(() => {
      if (Platform.OS === 'web' || section === initialSection) return;
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        setSection(initialSection);
        return true;
      });
      return () => sub.remove();
    }, [initialSection, section]),
  );

  const handleSelectSection = (next: SettingsSection) => {
    setSection(next);
    setRulerDragging(false);
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  };

  const activeDockItem =
    SETTINGS_DOCK_ITEMS.find(item => item.id === section) ?? SETTINGS_DOCK_ITEMS[0]!;
  const maxWidth = isExpanded ? 760 : 540;

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.screen}>
      {/* Ruled Header */}
      <View style={styles.headerRule}>
        <View style={[styles.headerInner, { maxWidth }]}>
          <BackHeader
            title="Settings"
            onBack={() => goBackOrReplace('/(tabs)')}
            right={<Text style={styles.headerTag}>{activeDockItem.headerTag}</Text>}
          />
        </View>
      </View>

      {/* Full-Width Instrument Canvas */}
      <ScrollView
        ref={scrollRef}
        scrollEnabled={!rulerDragging}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        style={styles.scroll}
        contentContainerStyle={[
          styles.content,
          { maxWidth },
          keyboardHeight > 0 && { paddingBottom: spacing.s32 + keyboardHeight },
        ]}
      >
        <ErrorMessage message={today.error ?? preferences.error} />

        {section === 'targets' && today.value && preferences.value ? (
          <TargetsSection
            key={`${preferences.value.energyUnit}:${preferences.value.weightUnit}`}
            goal={today.value.goal}
            preferences={preferences.value}
            onRulerDragStateChange={setRulerDragging}
          />
        ) : null}

        {section === 'units' && preferences.value ? (
          <UnitsSection
            key={preferences.value.mealSections.join('|')}
            preferences={preferences.value}
          />
        ) : null}

        {section === 'packs' ? <PacksSection preferences={preferences.value} /> : null}

        {section === 'ai' ? <AISection /> : null}

        {section === 'data' ? <DataSection preferences={preferences.value} /> : null}
      </ScrollView>

      {/* Bottom Thumb Dock (auto-hidden when soft keyboard is active) */}
      <BottomThumbDock active={section} onSelect={handleSelectSection} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.ground,
  },
  headerRule: {
    borderBottomWidth: 1,
    borderBottomColor: colors.hairline,
    backgroundColor: colors.ground,
  },
  headerInner: {
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: SCREEN_GUTTER,
  },
  headerTag: {
    ...fontFace('extrabold'),
    fontSize: fontSize.t10,
    letterSpacing: 0.9,
    color: colors.muted,
    opacity: 0.65,
    textAlign: 'right',
  },
  scroll: {
    flex: 1,
  },
  content: {
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: SCREEN_GUTTER,
    paddingTop: spacing.s16,
    paddingBottom: spacing.s32,
  },
});
