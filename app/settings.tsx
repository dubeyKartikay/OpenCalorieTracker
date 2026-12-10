import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useRef, useState, type ComponentRef } from 'react';
import { BackHandler, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { usePreferences, useTodayDiary } from '../src/app/AppRuntimeContext';
import { BackHeader, ErrorMessage, goBackOrReplace, useKeyboardHeight } from '../src/ui/components/primitives';
import {
  AISection,
  BottomThumbDock,
  DataSection,
  normalizeSectionParamKey,
  PacksSection,
  resolveSettingsSection,
  TargetsSection,
  UnitsSection,
  type SettingsSection,
} from '../src/ui/components/settings';
import { colors, SCREEN_GUTTER, spacing, useLayoutClass } from '../src/ui/tokens';

function hiddenPaneA11yProps(hidden: boolean) {
  if (!hidden) return {};
  return Platform.OS === 'web'
    ? ({ 'aria-hidden': true } as object)
    : ({ importantForAccessibility: 'no-hide-descendants' as const, accessibilityElementsHidden: true });
}

export default function Settings() {
  const params = useLocalSearchParams<{ section?: string | string[] }>();
  const sectionParamKey = normalizeSectionParamKey(params.section);
  const initialSection = resolveSettingsSection(params.section);
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [lastSectionParamKey, setLastSectionParamKey] = useState(sectionParamKey);
  const [rulerDragging, setRulerDragging] = useState(false);

  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const today = useTodayDiary();
  const preferences = usePreferences();
  const keyboardHeight = useKeyboardHeight();
  const { isExpanded } = useLayoutClass();

  if (sectionParamKey !== lastSectionParamKey) {
    setLastSectionParamKey(sectionParamKey);
    setSection(resolveSettingsSection(params.section));
    setRulerDragging(false);
  }

  useFocusEffect(
    useCallback(() => {
      if (Platform.OS === 'web' || section === initialSection) return;
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        setSection(initialSection);
        setRulerDragging(false);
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

  const maxWidth = isExpanded ? 760 : 540;

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.screen}>
      {/* Ruled Header */}
      <View style={styles.headerRule}>
        <View style={[styles.headerInner, { maxWidth }]}>
          <BackHeader
            title="Settings"
            onBack={() => goBackOrReplace('/(tabs)')}
          />
        </View>
      </View>

      {/* Full-Width Instrument Canvas — panes stay mounted so drafts, downloads & OAuth survive tab switches */}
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

        {today.value && preferences.value ? (
          <View
            style={section !== 'targets' ? styles.paneHidden : undefined}
            {...hiddenPaneA11yProps(section !== 'targets')}
          >
            <TargetsSection
              goal={today.value.goal}
              preferences={preferences.value}
              onRulerDragStateChange={setRulerDragging}
            />
          </View>
        ) : null}

        {preferences.value ? (
          <View
            style={section !== 'units' ? styles.paneHidden : undefined}
            {...hiddenPaneA11yProps(section !== 'units')}
          >
            <UnitsSection preferences={preferences.value} />
          </View>
        ) : null}

        <View
          style={section !== 'packs' ? styles.paneHidden : undefined}
          {...hiddenPaneA11yProps(section !== 'packs')}
        >
          <PacksSection preferences={preferences.value} />
        </View>

        <View
          style={section !== 'ai' ? styles.paneHidden : undefined}
          {...hiddenPaneA11yProps(section !== 'ai')}
        >
          <AISection active={section === 'ai'} />
        </View>

        <View
          style={section !== 'data' ? styles.paneHidden : undefined}
          {...hiddenPaneA11yProps(section !== 'data')}
        >
          <DataSection preferences={preferences.value} />
        </View>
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
  paneHidden: {
    display: 'none',
  },
});
