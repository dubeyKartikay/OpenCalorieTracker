import { describe, expect, it, vi } from 'vitest';
import { estimateTargetPreview } from '../../../../app/controller';
import { MACRO_PRESETS } from '../../settings/settingsMath';
import { activityLevels, coefficients, editTarget, emptyMacros, initialDetails, initialTargets, onboardingGoal, parseEntry, previewTarget, resolveMacros, resolveTarget, type Details } from '../setup';

const details: Details = {
  ageYears: 32, heightCm: 170, weightKg: 70, activityFactor: 1.375, equationCoefficient: -161, weeklyRateKg: 0.4,
};

describe('onboarding', () => {
  it('keeps the neutral coefficient and the chosen activity in the calculation', () => {
    expect(coefficients.map(option => option.label)).toEqual(['Male', 'Female', 'Unspecified']);
    for (const level of activityLevels) {
      const input = { ...details, equationCoefficient: coefficients[2].value, activityFactor: level.value };
      const { estimate } = previewTarget(true, 'maintain', input, estimateTargetPreview);
      expect(estimate?.breakdown.inputs).toMatchObject({ equationCoefficient: -78, activityAssumption: level.label });
      expect(level.example).toBeTruthy();
    }
  });

  it('keeps manual values and estimated presets independent when going back or changing goals', () => {
    const manual = editTarget(initialTargets, 'manual', { input: 2100, macros: { ...emptyMacros, protein_g: 115 } });
    const withPreset = editTarget(manual, 'review', { macros: MACRO_PRESETS[0] });
    const edited = editTarget(withPreset, 'review', { input: 2000 });
    expect(edited.manual).toEqual(manual.manual);
    expect(resolveMacros(edited.review.macros, resolveTarget(edited.review.input, null)).protein_g).toBe(100);
    expect(initialTargets.manual).toEqual({ input: null, macros: emptyMacros });
    expect(initialTargets.review).toEqual({ input: 'estimate', macros: emptyMacros });
  });

  it('rescales a preset with the target until a manual edit takes over', () => {
    const preset = MACRO_PRESETS[1];
    expect(resolveMacros(preset, null)).toEqual(emptyMacros);
    const grams = resolveMacros(preset, 2000);
    expect(grams).toEqual({ protein_g: 150, carbs_g: 224, fat_g: 56, fiber_g: 28 });
    expect(resolveMacros(preset, 2400).protein_g).toBe(180);
    const edited = { ...grams, protein_g: 135 };
    expect(resolveMacros(edited, 2400)).toEqual(edited);
    expect(resolveMacros(emptyMacros, 2000)).toEqual(emptyMacros);
  });

  it('invalidates the preview as soon as a required value is cleared or incomplete', () => {
    const estimate = vi.fn(estimateTargetPreview);
    for (const raw of ['', '3', '17', '18.5', '121']) {
      const ageYears = parseEntry('ageYears', raw);
      expect(ageYears).toBeNull();
      previewTarget(true, 'maintain', { ...details, ageYears }, estimate);
    }
    expect(estimate).not.toHaveBeenCalled();
    expect(parseEntry('ageYears', '32')).toBe(32);
    expect(parseEntry('heightCm', '0')).toBeNull();
    expect(parseEntry('weightKg', '72.')).toBe(72);
    expect(parseEntry('weightKg', '72.5')).toBe(72.5);
    expect(parseEntry('weightKg', '')).toBeNull();
  });

  it('distinguishes an unset macro from zero, and a cleared target from restoring the estimate', () => {
    expect(parseEntry('protein_g', '')).toBeNull();
    expect(parseEntry('protein_g', '0')).toBe(0);
    expect(parseEntry('protein_g', '88.5')).toBe(88.5);
    const { estimate } = previewTarget(true, 'maintain', details, estimateTargetPreview);
    expect(resolveTarget(parseEntry('energy', '2300'), estimate)).toBe(2300);
    expect(resolveTarget(parseEntry('energy', ''), estimate)).toBeNull();
    expect(resolveTarget(parseEntry('energy', '0'), estimate)).toBeNull();
    expect(resolveTarget('estimate', estimate)).toBe(estimate?.targetKcal);
  });

  it('requires an adult, a target mode and all measurements before estimating', () => {
    const estimate = vi.fn(estimateTargetPreview);
    previewTarget(false, 'gain', details, estimate);
    previewTarget(true, null, details, estimate);
    previewTarget(true, 'observe', details, estimate);
    previewTarget(true, 'lose', initialDetails, estimate);
    previewTarget(true, 'lose', { ...details, ageYears: 17 }, estimate);
    expect(estimate).not.toHaveBeenCalled();
    expect(onboardingGoal(false, 'observe', null, emptyMacros)).toBeNull();
    expect(onboardingGoal(false, 'gain', 2000, emptyMacros)).toBeNull();
  });

  it('keeps the selected activity assumption and suppresses weekly pace for maintenance', () => {
    const preview = previewTarget(true, 'maintain', details, estimateTargetPreview);
    expect(preview.estimate?.breakdown.inputs).toMatchObject({ activityAssumption: 'Light', weeklyRateKg: 0 });
    expect(preview.estimate?.targetKcal).toBe(preview.estimate?.maintenanceKcal);
  });

  it('keeps safeguards and exposes estimator errors without blocking manual entry', () => {
    const preview = previewTarget(true, 'lose', { ...details, weightKg: 30, heightCm: 140 }, estimateTargetPreview);
    expect(preview.estimate).toBeNull();
    expect(preview.error).toBeTruthy();
    expect(onboardingGoal(true, 'lose', 1800, emptyMacros)).toEqual({ mode: 'lose', target_kcal: 1800, ...emptyMacros });
  });

  it('drops any prior targets when switching to logging only', () => {
    const macros = { ...emptyMacros, protein_g: 80 };
    expect(onboardingGoal(true, 'observe', 2000, macros)).toEqual({ mode: 'observe', target_kcal: null, ...emptyMacros });
    expect(onboardingGoal(true, 'gain', 2000, macros)).toEqual({ mode: 'gain', target_kcal: 2000, ...macros });
    for (const target of [null, 0, -1, NaN]) expect(onboardingGoal(true, 'gain', target, macros)).toBeNull();
  });
});
