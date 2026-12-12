import { describe, expect, it } from 'vitest';
import {
  computeDeltaBand,
  computeGuidedBounds,
  computeMacroBreakdown,
  computeMacroPresetGrams,
  computeMifflinMaintenance,
  computePackBarRatio,
  computePackLadderStats,
  computeRulerRange,
  DEFAULT_RULER_MAX_KCAL,
  DEFAULT_RULER_MIN_KCAL,
  deriveGoalModeFromTarget,
  describeManualPolicyNotice,
  formatCompactCount,
  formatDeltaPace,
  formatThumbPace,
  hostLabel,
  kcalToRatio,
  MACRO_PRESETS,
  moveListItem,
  nextMealSlotName,
  normalizeSectionParamKey,
  nudgeMacroGrams,
  ratioToSnappedKcal,
  resolveSettingsSection,
  SETTINGS_DOCK_ITEMS,
  snapKcalToStep,
  validateMealSections,
} from '../settingsMath';

describe('resolveSettingsSection', () => {
  it('maps legacy and modern deep-link section params to the 5 dock stops', () => {
    expect(resolveSettingsSection(undefined)).toBe('targets');
    expect(resolveSettingsSection(null)).toBe('targets');
    expect(resolveSettingsSection('')).toBe('targets');
    expect(resolveSettingsSection('targets')).toBe('targets');
    expect(resolveSettingsSection('databases')).toBe('packs');
    expect(resolveSettingsSection('packs')).toBe('packs');
    expect(resolveSettingsSection('privacy')).toBe('data');
    expect(resolveSettingsSection('data')).toBe('data');
    expect(resolveSettingsSection('display')).toBe('units');
    expect(resolveSettingsSection('units')).toBe('units');
    expect(resolveSettingsSection('rhythm')).toBe('units');
    expect(resolveSettingsSection('ai')).toBe('ai');
    expect(resolveSettingsSection('chatgpt')).toBe('ai');
    expect(resolveSettingsSection('  DATABASES  ')).toBe('packs');
    expect(resolveSettingsSection(['privacy', 'targets'])).toBe('data');
    expect(resolveSettingsSection('unknown-section')).toBe('targets');
  });

  it('normalizes repeated query param arrays to a stable scalar key', () => {
    const firstRenderArray = ['databases', 'targets'];
    const secondRenderArray = ['databases', 'targets'];
    expect(firstRenderArray).not.toBe(secondRenderArray);
    expect(normalizeSectionParamKey(firstRenderArray)).toBe(normalizeSectionParamKey(secondRenderArray));
    expect(normalizeSectionParamKey(undefined)).toBe('');
    expect(normalizeSectionParamKey('privacy')).toBe('privacy');
  });

  it('defines the 5 dock stops in exact order', () => {
    expect(SETTINGS_DOCK_ITEMS.map(item => item.id)).toEqual([
      'targets',
      'units',
      'packs',
      'ai',
      'data',
    ]);
  });
});

describe('calorie tick-ruler math', () => {
  it('defaults to [1200, 3400] kcal and expands smoothly for out-of-range target or TDEE', () => {
    expect(computeRulerRange(2200, 2600)).toEqual({
      min: DEFAULT_RULER_MIN_KCAL,
      max: DEFAULT_RULER_MAX_KCAL,
    });
    expect(computeRulerRange(null, null)).toEqual({
      min: DEFAULT_RULER_MIN_KCAL,
      max: DEFAULT_RULER_MAX_KCAL,
    });
    expect(computeRulerRange(1050, 2100)).toEqual({ min: 900, max: 3400 });
    expect(computeRulerRange(2400, 3850)).toEqual({ min: 1200, max: 4100 });
    expect(computeRulerRange(200, 5000)).toEqual({ min: 400, max: 5200 });
  });

  it('snaps kcal values in 25 kcal increments and clamps to bounds', () => {
    expect(snapKcalToStep(2263)).toBe(2275);
    expect(snapKcalToStep(2262)).toBe(2250);
    expect(snapKcalToStep(900)).toBe(1200);
    expect(snapKcalToStep(4500)).toBe(3400);
    expect(snapKcalToStep(Number.NaN)).toBe(1200);
  });

  it('converts between kcal and clamped track ratio accurately (including TDEE snap)', () => {
    expect(kcalToRatio(1200, 1200, 3400)).toBe(0);
    expect(kcalToRatio(3400, 1200, 3400)).toBe(1);
    expect(kcalToRatio(2300, 1200, 3400)).toBeCloseTo(0.5, 5);
    expect(kcalToRatio(500, 1200, 3400)).toBe(0);
    expect(kcalToRatio(5000, 1200, 3400)).toBe(1);
    expect(ratioToSnappedKcal(0.5, 1200, 3400)).toBe(2300);
    expect(ratioToSnappedKcal(-0.2, 1200, 3400)).toBe(1200);
    expect(ratioToSnappedKcal(1.4, 1200, 3400)).toBe(3400);
    // Magnetic snap within 30 kcal of TDEE
    const nearTdeeRatio = kcalToRatio(2685, 1200, 3400);
    expect(ratioToSnappedKcal(nearTdeeRatio, 1200, 3400, 25, 2705)).toBe(2705);
    // Guided bounds clamp out-of-policy drags while keeping TDEE snap
    const policyBounds = computeGuidedBounds(2759, { minimumKcal: 1500, maxWeeklyRateKg: 0.8, kcalPerKg: 7700 });
    expect(policyBounds).toMatchObject({ status: 'ok', minKcal: 1879, maxKcal: 3639 });
    const okBounds = policyBounds && policyBounds.status === 'ok' ? policyBounds : null;
    expect(ratioToSnappedKcal(0, 1200, 3800, 25, 2759, okBounds)).toBe(1879);
    expect(ratioToSnappedKcal(1, 1200, 3800, 25, 2759, okBounds)).toBe(3639);
  });

  it('enforces 1,500 kcal floor, 1% body weight/wk cap, and infeasible floor/cap conflicts', () => {
    const policy = { minimumKcal: 1500, maxWeeklyRateKg: 0.8, kcalPerKg: 7700 };
    expect(computeGuidedBounds(2759, policy)).toMatchObject({ status: 'ok', minKcal: 1879, maxKcal: 3639 });
    expect(computeGuidedBounds(1400, { minimumKcal: 1500, maxWeeklyRateKg: 0.5, kcalPerKg: 7700 })).toMatchObject({
      status: 'ok',
      minKcal: 1500,
      maxKcal: 1950,
    });
    expect(computeGuidedBounds(null, policy)).toBeNull();

    // 70yo, 40 kg, 150 cm, female (-161), Low (1.2) -> BMR 826.5, maintenance 991.8, max +440 = 1,431.8 < 1,500 floor
    const raw = computeMifflinMaintenance(40, 150, 70, -161, 1.2);
    expect(raw?.bmrKcal).toBeCloseTo(826.5, 4);
    expect(raw?.maintenanceKcal).toBeCloseTo(991.8, 4);
    const infeasible = computeGuidedBounds(raw?.maintenanceKcal ?? null, {
      minimumKcal: 1500,
      maxWeeklyRateKg: 0.4,
      kcalPerKg: 7700,
    });
    expect(infeasible?.status).toBe('infeasible');

    expect(describeManualPolicyNotice(1400, 2759, policy)).toContain('1,500 kcal');
    expect(describeManualPolicyNotice(1650, 2759, policy)).toContain('0.8 kg/wk');
    expect(describeManualPolicyNotice(2200, 2759, policy)).toBeNull();
    expect(describeManualPolicyNotice(null, 2759, policy)).toBeNull();
  });

  it('derives goal mode from target relative to TDEE', () => {
    expect(deriveGoalModeFromTarget(2200, 2705, 'maintain', true)).toBe('observe');
    expect(deriveGoalModeFromTarget(2265, 2705, 'maintain', false)).toBe('lose');
    expect(deriveGoalModeFromTarget(2705, 2705, 'lose', false)).toBe('maintain');
    expect(deriveGoalModeFromTarget(2715, 2705, 'lose', false)).toBe('maintain');
    expect(deriveGoalModeFromTarget(3255, 2705, 'lose', false)).toBe('gain');
    expect(deriveGoalModeFromTarget(2100, null, 'lose', false)).toBe('lose');
    expect(deriveGoalModeFromTarget(2100, null, 'observe', false)).toBe('maintain');
  });

  it('formats floating thumb weekly pace badge in red, accent, green, or amber', () => {
    expect(formatThumbPace(2265, null, 'kg')).toBeNull();
    expect(formatThumbPace(2265, 2705, 'kg')).toEqual({ text: '−0.4 kg/wk', tone: 'danger' });
    expect(formatThumbPace(2705, 2705, 'kg')).toEqual({ text: '0.0 kg/wk', tone: 'accent' });
    expect(formatThumbPace(3255, 2705, 'kg')).toEqual({ text: '+0.5 kg/wk', tone: 'success' });
    expect(formatThumbPace(1400, 2705, 'kg')).toEqual({ text: '−1.2 kg/wk', tone: 'warning' });
    expect(formatThumbPace(3255, 2705, 'lb')).toEqual({ text: '+1.1 lb/wk', tone: 'success' });
  });

  it('computes deficit, surplus, and below-floor warning delta bands', () => {
    expect(computeDeltaBand(2000, null, 1200, 3400)).toBeNull();
    expect(computeDeltaBand(null, 2500, 1200, 3400)).toBeNull();

    const deficit = computeDeltaBand(2000, 2500, 1200, 3400);
    expect(deficit?.tone).toBe('deficit');
    expect(deficit?.leftRatio).toBeCloseTo(800 / 2200, 5);
    expect(deficit?.widthRatio).toBeCloseTo(500 / 2200, 5);

    const surplus = computeDeltaBand(2900, 2500, 1200, 3400);
    expect(surplus?.tone).toBe('surplus');
    expect(surplus?.leftRatio).toBeCloseTo(1300 / 2200, 5);
    expect(surplus?.widthRatio).toBeCloseTo(400 / 2200, 5);

    const belowFloor = computeDeltaBand(1400, 2500, 1200, 3400);
    expect(belowFloor?.tone).toBe('warning');
  });

  it('formats live daily deficit/surplus summary clearly across modes and units', () => {
    expect(formatDeltaPace(2000, 2500, 'observe', 'kcal')).toEqual({
      text: '',
      tone: 'muted',
    });

    expect(formatDeltaPace(1975, 2341, 'lose', 'kcal')).toEqual({
      text: '366 kcal/day deficit',
      tone: 'danger',
    });

    expect(formatDeltaPace(2550, 2550, 'maintain', 'kcal')).toEqual({
      text: 'At maintenance',
      tone: 'accent',
    });
    expect(formatDeltaPace(2551, 2550, 'maintain', 'kcal')).toEqual({
      text: 'Near maintenance',
      tone: 'accent',
    });

    expect(formatDeltaPace(2800, 2300, 'gain', 'kcal')).toEqual({
      text: '500 kcal/day surplus',
      tone: 'success',
    });

    const kjWarning = formatDeltaPace(1400, 2200, 'lose', 'kJ');
    expect(kjWarning.tone).toBe('warning');
    expect(kjWarning.text).toBe('3,347 kJ/day deficit');

    expect(formatDeltaPace(1400, null, 'lose', 'kcal')).toEqual({
      text: 'Below 1,500 kcal floor',
      tone: 'warning',
    });
    expect(formatDeltaPace(1400, null, 'lose', 'kJ')).toEqual({
      text: 'Below 6,276 kJ floor',
      tone: 'warning',
    });
    expect(formatDeltaPace(2100, null, 'maintain', 'kcal')).toEqual({
      text: '',
      tone: 'muted',
    });
  });
});

describe('macro split & nudge helpers', () => {
  it('computes 4P:4C:9F percentages and total kcal', () => {
    const breakdown = computeMacroBreakdown(150, 200, 60);
    // 600 + 800 + 540 = 1940
    expect(breakdown.totalKcal).toBe(1940);
    expect(breakdown.proteinPct).toBe(31);
    expect(breakdown.carbsPct).toBe(41);
    expect(breakdown.fatPct).toBe(28);
  });

  it('handles empty or zero macros gracefully', () => {
    expect(computeMacroBreakdown(null, null, null)).toEqual({
      proteinPct: 0,
      carbsPct: 0,
      fatPct: 0,
      totalKcal: null,
    });
    expect(computeMacroBreakdown(0, 0, 0)).toEqual({
      proteinPct: 0,
      carbsPct: 0,
      fatPct: 0,
      totalKcal: null,
    });
  });

  it('nudges gram values in 5g increments with clamping', () => {
    expect(nudgeMacroGrams('', 5)).toBe('5');
    expect(nudgeMacroGrams('150', 5)).toBe('155');
    expect(nudgeMacroGrams('150', -5)).toBe('145');
    expect(nudgeMacroGrams('3', -5)).toBe('0');
    expect(nudgeMacroGrams('998', 5)).toBe('999');
  });

  it('computes evidence-based macro preset gram targets across calorie budgets', () => {
    for (const preset of MACRO_PRESETS) {
      expect(preset.proteinPct + preset.carbsPct + preset.fatPct).toBe(100);
      for (const kcal of [500, 1500, 1975, 2400, 2875, 3200, 4500]) {
        const grams = computeMacroPresetGrams(kcal, preset);
        expect(grams.proteinG).toBeGreaterThan(0);
        expect(grams.carbsG).toBeGreaterThan(0);
        expect(grams.fatG).toBeGreaterThan(0);
        expect(grams.fiberG).toBeGreaterThan(0);
        expect(grams.fiberG).toBeLessThanOrEqual(grams.carbsG);
        const totalKcal = grams.proteinG * 4 + grams.carbsG * 4 + grams.fatG * 9;
        expect(Math.abs(totalKcal - kcal)).toBeLessThanOrEqual(5);
      }
    }

    const targets = Object.fromEntries(
      MACRO_PRESETS.map(preset => [preset.id, computeMacroPresetGrams(2000, preset)]),
    );
    expect(targets).toMatchObject({
      balanced: { proteinG: 100, carbsG: 249, fatG: 67, fiberG: 28 },
      high_protein: { proteinG: 150, carbsG: 224, fatG: 56, fiberG: 28 },
      low_carb: { proteinG: 125, carbsG: 101, fatG: 122, fiberG: 28 },
      keto: { proteinG: 100, carbsG: 25, fatG: 167, fiberG: 15 },
      endurance: { proteinG: 100, carbsG: 301, fatG: 44, fiberG: 28 },
    });

    // Keto caps carbs at 50g even on high calorie targets
    const ketoPreset = MACRO_PRESETS.find(preset => preset.id === 'keto')!;
    const highKcalKeto = computeMacroPresetGrams(4500, ketoPreset);
    expect(highKcalKeto.carbsG).toBe(50);
    expect(highKcalKeto.proteinG).toBe(225);
    expect(highKcalKeto.fatG).toBe(378);
  });
});

describe('meal spine list helpers', () => {
  it('moves items up and down without mutating the source array', () => {
    const initial = ['Breakfast', 'Lunch', 'Snack', 'Dinner'];
    expect(moveListItem(initial, 1, -1)).toEqual(['Lunch', 'Breakfast', 'Snack', 'Dinner']);
    expect(moveListItem(initial, 1, 1)).toEqual(['Breakfast', 'Snack', 'Lunch', 'Dinner']);
    expect(moveListItem(initial, 0, -1)).toEqual(initial);
    expect(moveListItem(initial, 3, 1)).toEqual(initial);
    expect(initial).toEqual(['Breakfast', 'Lunch', 'Snack', 'Dinner']);
  });

  it('validates meal sections for non-empty unique names', () => {
    expect(validateMealSections([' Breakfast ', 'Lunch'])).toEqual({
      ok: true,
      sections: ['Breakfast', 'Lunch'],
    });
    expect(validateMealSections([])).toEqual({
      ok: false,
      error: 'Keep at least one meal slot',
    });
    expect(validateMealSections(['Breakfast', '  '])).toEqual({
      ok: false,
      error: 'Give each meal section a unique, non-empty name',
    });
    expect(validateMealSections(['Lunch', 'Lunch'])).toEqual({
      ok: false,
      error: 'Give each meal section a unique, non-empty name',
    });
  });

  it('generates unused default meal slot names', () => {
    expect(nextMealSlotName(['Breakfast', 'Lunch', 'Snack', 'Dinner'])).toBe('Pre-workout');
    expect(nextMealSlotName(['Breakfast', 'Pre-workout', 'Afternoon', 'Evening', 'Late snack'])).toBe('Meal 6');
  });
});

describe('pack ladder helpers', () => {
  it('summarizes active packs and normalizes bar ratios', () => {
    const stats = computePackLadderStats([
      { enabled: true, mounted: true, foodCount: 18420 },
      { enabled: true, mounted: true, foodCount: 21340 },
      { enabled: false, mounted: true, foodCount: 8480 },
      { enabled: true, mounted: false, foodCount: 5000 },
    ]);
    expect(stats).toEqual({
      activeCount: 2,
      totalFoods: 39760,
      maxFoods: 21340,
    });

    expect(computePackBarRatio(21340, 21340)).toBe(1);
    expect(computePackBarRatio(50, 21340)).toBe(0.06);
    expect(computePackBarRatio(0, 21340)).toBe(0);
    expect(computePackBarRatio(null, 21340)).toBe(0);
  });

  it('formats compact counts and URL hosts safely', () => {
    expect(formatCompactCount(0)).toBe('0');
    expect(formatCompactCount(840)).toBe((840).toLocaleString());
    expect(formatCompactCount(48240)).toBe(`${(48.2).toLocaleString()}k`);
    expect(formatCompactCount(12000)).toBe(`${(12).toLocaleString()}k`);
    expect(formatCompactCount(145000)).toBe(`${(145).toLocaleString()}k`);

    expect(hostLabel('https://cdn.example.com/packs/manifest.json')).toBe('cdn.example.com');
    expect(hostLabel('not-a-url')).toBe('not-a-url');
  });
});
