import { router, useIsFocused } from 'expo-router';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { BackHandler, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  cachePreferences, useAction, useAppRuntime, useLaunchBrand, usePreferences, useReleaseLaunchBrandHandoff,
} from '../src/app/AppRuntimeContext';
import { DoopIcon } from '../src/ui/components/DoopIcons';
import { RevealPanel } from '../src/ui/components/doop/Motion';
import { getLaunchBrandSpace } from '../src/ui/components/launchBrandState';
import { ActivityPicker, AdultConfirmation, Choices, useSetupEditor, ValueStrip } from '../src/ui/components/onboarding/Controls';
import { FoodPacks } from '../src/ui/components/onboarding/FoodPacks';
import { GoalPicker } from '../src/ui/components/onboarding/GoalPicker';
import {
  coefficients, displayWeight, editTarget, initialDetails, initialTargets, onboardingGoal, previewTarget, resolveMacros, resolveTarget, type Mode,
} from '../src/ui/components/onboarding/setup';
import { Targets } from '../src/ui/components/onboarding/Targets';
import { energy, ErrorMessage, number } from '../src/ui/components/primitives';
import { deriveGoalModeFromTarget, KG_TO_LB } from '../src/ui/components/settings/settingsMath';
import { ConsolePrimaryButton } from '../src/ui/components/settings/shared';
import { hapticLight, hapticSuccess } from '../src/ui/haptics';
import { colors, fontFace, SCREEN_GUTTER } from '../src/ui/tokens';

type Step = 'welcome' | 'goal' | 'estimate' | 'manual' | 'review';
const titles = { goal: 'Your goal', estimate: 'Your details', manual: 'Daily targets', review: 'Daily targets' };

export default function Onboarding() {
  const { controller } = useAppRuntime();
  const preferences = usePreferences().value;
  const action = useAction();
  const focused = useIsFocused();
  const { height } = useWindowDimensions();
  const [step, setStep] = useState<Step>('welcome');
  const [manualFrom, setManualFrom] = useState<'goal' | 'estimate'>('goal');
  const previous = step === 'goal' ? 'welcome' : step === 'review' ? 'estimate' : step === 'manual' ? manualFrom : 'goal';
  const settled = useLaunchBrand(focused && step === 'welcome');
  useReleaseLaunchBrandHandoff();

  const [adult, setAdult] = useState(false);
  const [mode, setMode] = useState<Mode | null>(null);
  const [energyUnit, setEnergyUnit] = useState(preferences?.energyUnit ?? 'kcal');
  const [weightUnit, setWeightUnit] = useState(preferences?.weightUnit ?? 'kg');
  const [details, setDetails] = useState(initialDetails);
  // Keep the two drafts independent when navigating back through the estimator.
  const [targets, setTargets] = useState(initialTargets);
  const [choosingPacks, setChoosingPacks] = useState(false);
  const editor = useSetupEditor();
  const { active, close, attachScroll } = editor;
  const [dragging, setDragging] = useState(false);

  const preview = useMemo(() => previewTarget(adult, mode, details, input => controller.estimateTargetPreview(input)),
    [adult, mode, details, controller]);
  const estimate = step === 'review' ? preview.estimate : null;
  const { input: targetInput, macros: macroDraft } = targets[step === 'review' ? 'review' : 'manual'];
  const reviewTarget = resolveTarget(targets.review.input, preview.estimate);
  const target = resolveTarget(targetInput, estimate);
  const effectiveMode = typeof targetInput === 'number' && estimate && mode
    ? deriveGoalModeFromTarget(targetInput, estimate.maintenanceKcal, mode) : mode;
  const goal = onboardingGoal(adult, effectiveMode, target, resolveMacros(macroDraft, target));
  const readyForPacks = step === 'manual' || step === 'review' || (step === 'goal' && mode === 'observe');

  useEffect(() => {
    if (!focused || step === 'welcome') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (active) close();
      else if (!action.busy) {
        if (choosingPacks) setChoosingPacks(false);
        else setStep(previous);
      }
      return true;
    });
    return () => subscription.remove();
  }, [action.busy, active, choosingPacks, close, focused, previous, step]);

  const finish = async () => {
    if (!goal || !readyForPacks) return;
    const saved = await controller.completeOnboarding({ ageConfirmed18Plus: true, energyUnit, weightUnit, goal });
    cachePreferences(controller, saved);
    hapticSuccess();
    router.replace('/(tabs)');
  };

  const navigate = (next: Step) => {
    close();
    setStep(next);
  };

  if (step === 'welcome') return (
    <SafeAreaView style={styles.root}>
      <View style={{ height: getLaunchBrandSpace(height) }} />
      <ScrollView contentContainerStyle={styles.welcome}>
        <RevealPanel visible={settled} direction="up" style={styles.welcomeContent}>
          <Text accessibilityRole="header" style={styles.wordmark} numberOfLines={1} adjustsFontSizeToFit>
            Open<Text style={styles.red}>C</Text>alorie<Text style={styles.green}>T</Text>racker
          </Text>
          <View style={styles.actions}>
            <AdultConfirmation checked={adult} onChange={setAdult} />
            <ConsolePrimaryButton label="Let’s get started" disabled={!settled || !adult}
              onPress={() => { if (settled && adult) { hapticLight(); setStep('goal'); } }} />
          </View>
        </RevealPanel>
      </ScrollView>
    </SafeAreaView>
  );

  const goManual = () => {
    setManualFrom(step === 'estimate' ? 'estimate' : 'goal');
    setStep('manual');
    if (typeof targets.manual.input === 'number') close();
    else editor.toggle('energy');
  };

  const page = (children: ReactNode) => (
    <SafeAreaView style={styles.root}>
      <View style={styles.page}>
        <View style={styles.header}>
          <Pressable accessibilityRole="button" accessibilityLabel="Back" disabled={action.busy}
            onPress={() => choosingPacks ? setChoosingPacks(false) : navigate(previous)} style={styles.back}>
            <DoopIcon name="back" size={28} />
          </Pressable>
          <Text accessibilityRole="header" accessibilityLiveRegion="polite" style={styles.title}>{choosingPacks ? 'Food packs' : titles[step]}</Text>
        </View>
        {children}
      </View>
    </SafeAreaView>
  );

  if (choosingPacks) {
    return page(<FoodPacks key={preferences?.packCatalogUrl} catalogUrl={preferences?.packCatalogUrl} action={action} finish={finish} />);
  }

  return page(
    <>
      <ScrollView key={step} ref={attachScroll} scrollEventThrottle={16}
        onScroll={event => editor.trackScroll(event.nativeEvent.contentOffset.y)}
        scrollEnabled={!dragging} contentContainerStyle={styles.content}
        pointerEvents={action.busy ? 'none' : 'auto'}>
        {step === 'goal' && <>
          <GoalPicker mode={mode} choose={next => {
            if (mode !== next) setTargets(initialTargets);
            setMode(next);
          }} />
          <View style={styles.units}>
            <View style={styles.unit}>
              <Choices label="Weight" value={weightUnit} onChange={setWeightUnit}
                options={[{ value: 'kg', label: 'kg' }, { value: 'lb', label: 'lb' }]} />
            </View>
            <View style={styles.unit}>
              <Choices label="Energy" value={energyUnit} onChange={setEnergyUnit}
                options={[{ value: 'kcal', label: 'kcal' }, { value: 'kJ', label: 'kJ' }]} />
            </View>
          </View>
        </>}
        {step === 'estimate' && <>
          <Choices label="Estimation formula" options={coefficients} value={details.equationCoefficient}
            onChange={equationCoefficient => setDetails({ ...details, equationCoefficient })} />
          <ActivityPicker value={details.activityFactor}
            onChange={activityFactor => setDetails({ ...details, activityFactor })} />
          {(mode === 'lose' || mode === 'gain') && <Choices label={mode === 'lose' ? 'Weekly loss' : 'Weekly gain'}
            options={[0.25, 0.4, 0.5].map(value => ({ value, label: `${number(displayWeight(value, weightUnit), 2)} ${weightUnit}` }))}
            value={details.weeklyRateKg} onChange={weeklyRateKg => setDetails({ ...details, weeklyRateKg })} />}
          <ValueStrip editor={editor} entries={[
            { field: 'ageYears', label: 'Age', unit: 'yrs', value: details.ageYears,
              onChange: ageYears => setDetails(prev => ({ ...prev, ageYears })) },
            { field: 'heightCm', label: 'Height', unit: 'cm', value: details.heightCm,
              onChange: heightCm => setDetails(prev => ({ ...prev, heightCm })) },
            { field: 'weightKg', label: 'Weight', unit: weightUnit,
              value: details.weightKg === null ? null : displayWeight(details.weightKg, weightUnit),
              onChange: value => setDetails(prev => ({
                ...prev, weightKg: value === null ? null : weightUnit === 'lb' ? value / KG_TO_LB : value,
              })) },
          ]} />
          <ErrorMessage message={preview.error} />
        </>}
        {(step === 'manual' || step === 'review') && effectiveMode &&
          <Targets mode={effectiveMode} energyUnit={energyUnit} weightUnit={weightUnit} estimate={estimate}
            targetInput={targetInput} setTargetInput={input => setTargets(prev => editTarget(prev, step, { input }))}
            macroDraft={macroDraft} setMacroDraft={macros => setTargets(prev => editTarget(prev, step, { macros }))}
            editor={editor} setDragging={setDragging} />}
      </ScrollView>
      <View style={styles.footer}>
        {readyForPacks ? <>
          <ErrorMessage message={action.error} />
          <ConsolePrimaryButton label="Choose food packs" disabled={action.busy || !goal}
            onPress={() => { close(); setChoosingPacks(true); }} />
          <Pressable accessibilityRole="button" disabled={action.busy || !goal} onPress={() => void action.run(finish)}
            style={[styles.secondary, (action.busy || !goal) && styles.disabled]}>
            <Text style={styles.secondaryText}>Start without downloading</Text>
          </Pressable>
        </> : <>
          {step === 'goal'
            ? <ConsolePrimaryButton label="Estimate target" disabled={!mode} onPress={() => setStep('estimate')} />
            : <ConsolePrimaryButton disabled={!preview.estimate}
                label={preview.estimate && reviewTarget !== null ? `Review · ${energy(reviewTarget, energyUnit)}/day` : 'Review target'}
                onPress={() => navigate('review')} />}
          <Pressable accessibilityRole="button" disabled={!mode} onPress={goManual} style={[styles.secondary, !mode && styles.disabled]}>
            <DoopIcon name="edit" size={17} color={colors.muted} />
            <Text style={styles.secondaryText}>Set target manually</Text>
          </Pressable>
        </>}
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.ground },
  page: { flex: 1, width: '100%', maxWidth: 520, alignSelf: 'center' },
  welcome: { flexGrow: 1, width: '100%', maxWidth: 520, alignSelf: 'center', paddingHorizontal: SCREEN_GUTTER },
  welcomeContent: { flexGrow: 1, justifyContent: 'space-between', paddingBottom: 20, gap: 20 },
  wordmark: { ...fontFace('extrabold'), fontSize: 25, color: colors.ink, letterSpacing: -0.8, textAlign: 'center' },
  red: { color: colors.danger },
  green: { color: colors.success },
  actions: { gap: 10 },
  header: { flexDirection: 'row', alignItems: 'center', paddingVertical: 12, paddingLeft: 6, paddingRight: SCREEN_GUTTER, gap: 4 },
  back: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  title: { ...fontFace('extrabold'), fontSize: 28, letterSpacing: -0.9, color: colors.ink, flex: 1 },
  content: { paddingHorizontal: SCREEN_GUTTER, paddingTop: 8, paddingBottom: 28, gap: 24 },
  units: { flexDirection: 'row', gap: 20, flexWrap: 'wrap' },
  unit: { flex: 1, minWidth: 138 },
  footer: { paddingTop: 12, paddingBottom: 6, paddingHorizontal: SCREEN_GUTTER, gap: 6, borderTopWidth: 1, borderTopColor: colors.hairline },
  secondary: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', minHeight: 48, gap: 8 },
  secondaryText: { ...fontFace('semibold'), fontSize: 14, color: colors.muted, flexShrink: 1 },
  disabled: { opacity: 0.45 },
});
