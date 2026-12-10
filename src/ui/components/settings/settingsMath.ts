import { kcalToKj } from '../../../domain';
import type { GoalPeriod } from '../../../domain';
import type { DoopIconName } from '../DoopIcons';

export type SettingsSection = 'targets' | 'units' | 'packs' | 'ai' | 'data';

export interface SettingsDockItem {
  id: SettingsSection;
  icon: DoopIconName;
  label: string;
  headerTag: string;
}

export const SETTINGS_DOCK_ITEMS: readonly SettingsDockItem[] = [
  { id: 'targets', icon: 'ringMark', label: 'Targets', headerTag: 'TARGETS' },
  { id: 'units', icon: 'sliders', label: 'Units', headerTag: 'UNITS' },
  { id: 'packs', icon: 'database', label: 'Packs', headerTag: 'PACKS' },
  { id: 'ai', icon: 'sparkle', label: 'AI', headerTag: 'AI' },
  { id: 'data', icon: 'shield', label: 'Data', headerTag: 'DATA' },
] as const;

export const DEFAULT_RULER_MIN_KCAL = 1200;
export const DEFAULT_RULER_MAX_KCAL = 3400;
export const RULER_STEP_KCAL = 25;
export const RULER_FLOOR_KCAL = 1500;
export const RULER_TDEE_SNAP_KCAL = 30;
export const MAINTAIN_TOLERANCE_KCAL = 15;
export const KCAL_PER_KG = 7700;
export const KG_TO_LB = 2.2046226218;

/** Normalize Expo Router `?section=` params (string or fresh string[]) into a stable scalar key. */
export function normalizeSectionParamKey(param?: string | readonly string[] | null): string {
  if (Array.isArray(param)) return param.join('\u0000');
  return typeof param === 'string' ? param : '';
}

/** Map legacy and current `?section=` deep-link query params to a console dock tab. */
export function resolveSettingsSection(param?: string | readonly string[] | null): SettingsSection {
  const raw = Array.isArray(param) ? param[0] : param;
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  switch (normalized) {
    case 'databases':
    case 'packs':
      return 'packs';
    case 'privacy':
    case 'data':
      return 'data';
    case 'display':
    case 'units':
    case 'rhythm':
      return 'units';
    case 'ai':
    case 'chatgpt':
      return 'ai';
    case 'targets':
    default:
      return 'targets';
  }
}

export interface RulerRange {
  min: number;
  max: number;
}

/**
 * Compute calorie ruler bounds. Starts at [1200, 3400] kcal and expands smoothly on
 * 100 kcal boundaries whenever target, TDEE, or guided bounds sit outside the default range.
 */
export function computeRulerRange(
  targetKcal: number | null,
  tdeeKcal: number | null,
  guidedBounds?: { minKcal: number; maxKcal: number } | null,
): RulerRange {
  let min = DEFAULT_RULER_MIN_KCAL;
  let max = DEFAULT_RULER_MAX_KCAL;
  const values = [targetKcal, tdeeKcal, guidedBounds?.minKcal ?? null, guidedBounds?.maxKcal ?? null].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0,
  );
  for (const value of values) {
    if (value < min) {
      min = Math.max(400, Math.floor((value - 100) / 100) * 100);
    }
    if (value > max) {
      max = Math.ceil((value + 200) / 100) * 100;
    }
  }
  if (max <= min) {
    max = min + 200;
  }
  return { min, max };
}

/** Snap a calorie value to the nearest step (default 25 kcal) and clamp within [min, max]. */
export function snapKcalToStep(
  kcal: number,
  step = RULER_STEP_KCAL,
  min = DEFAULT_RULER_MIN_KCAL,
  max = DEFAULT_RULER_MAX_KCAL,
): number {
  const safeStep = step > 0 && Number.isFinite(step) ? step : RULER_STEP_KCAL;
  if (!Number.isFinite(kcal)) return min;
  const clamped = Math.min(max, Math.max(min, kcal));
  const snapped = Math.round(clamped / safeStep) * safeStep;
  return Math.min(max, Math.max(min, snapped));
}

/** Convert a calorie value to a clamped [0, 1] track ratio. */
export function kcalToRatio(kcal: number, min: number, max: number): number {
  if (!Number.isFinite(kcal) || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    return 0;
  }
  return Math.min(1, Math.max(0, (kcal - min) / (max - min)));
}

export type GuidedRulerBounds =
  | {
      status: 'ok';
      minKcal: number;
      maxKcal: number;
      minimumKcal: number;
      maxWeeklyRateKg: number;
    }
  | {
      status: 'infeasible';
      minimumKcal: number;
      maxWeeklyRateKg: number;
      reason: string;
    };

export interface TargetPolicyLike {
  minimumKcal: number;
  maxWeeklyRateKg: number;
  kcalPerKg: number;
}

/** Raw unrounded Mifflin–St Jeor BMR and maintenance kcal, independent of floor/cap feasibility. */
export function computeMifflinMaintenance(
  weightKg: number | null,
  heightCm: number | null,
  ageYears: number | null,
  coefficient: 5 | -161 | -78 | null,
  activityFactor: number,
): { bmrKcal: number; maintenanceKcal: number } | null {
  if (
    weightKg == null ||
    heightCm == null ||
    ageYears == null ||
    coefficient == null ||
    !Number.isFinite(weightKg) ||
    !Number.isFinite(heightCm) ||
    !Number.isFinite(ageYears) ||
    !Number.isFinite(activityFactor) ||
    weightKg <= 0 ||
    heightCm <= 0 ||
    ageYears < 18 ||
    activityFactor < 1 ||
    activityFactor > 3
  ) {
    return null;
  }
  const bmrKcal = 10 * weightKg + 6.25 * heightCm - 5 * ageYears + coefficient;
  const maintenanceKcal = bmrKcal * activityFactor;
  if (!Number.isFinite(maintenanceKcal) || maintenanceKcal <= 0) return null;
  return { bmrKcal, maintenanceKcal };
}

/**
 * Compute guided slider bounds from unrounded maintenance TDEE and the documented target policy
 * (1,500 kcal floor and max weekly rate cap, e.g. 1% body weight/week).
 * Explicitly reports `status: 'infeasible'` when the floor and weekly rate cap conflict.
 */
export function computeGuidedBounds(
  maintenanceKcal: number | null,
  policy: TargetPolicyLike | null,
): GuidedRulerBounds | null {
  if (
    maintenanceKcal == null ||
    !Number.isFinite(maintenanceKcal) ||
    maintenanceKcal <= 0 ||
    policy == null ||
    !Number.isFinite(policy.minimumKcal) ||
    !Number.isFinite(policy.maxWeeklyRateKg) ||
    !Number.isFinite(policy.kcalPerKg) ||
    policy.kcalPerKg <= 0
  ) {
    return null;
  }
  const maxDailyDelta = (policy.maxWeeklyRateKg * policy.kcalPerKg) / 7;
  const minKcal = Math.max(Math.ceil(policy.minimumKcal), Math.ceil(maintenanceKcal - maxDailyDelta));
  const rawMaxKcal = Math.floor(maintenanceKcal + maxDailyDelta);
  if (rawMaxKcal < minKcal) {
    return {
      status: 'infeasible',
      minimumKcal: policy.minimumKcal,
      maxWeeklyRateKg: policy.maxWeeklyRateKg,
      reason: `Maintenance (${Math.round(maintenanceKcal).toLocaleString('en-US')} kcal) conflicts with the ${Math.round(policy.minimumKcal).toLocaleString('en-US')} kcal floor and ${policy.maxWeeklyRateKg.toFixed(1)} kg/wk cap. Enter a target manually or turn off Daily calorie target.`,
    };
  }
  return {
    status: 'ok',
    minKcal,
    maxKcal: rawMaxKcal,
    minimumKcal: policy.minimumKcal,
    maxWeeklyRateKg: policy.maxWeeklyRateKg,
  };
}

/** Neutral notice when a manually entered target falls below the documented floor or exceeds the rate cap. */
export function describeManualPolicyNotice(
  targetKcal: number | null,
  maintenanceKcal: number | null,
  policy: TargetPolicyLike | null,
): string | null {
  if (targetKcal == null || !Number.isFinite(targetKcal)) return null;
  const floor = policy?.minimumKcal ?? RULER_FLOOR_KCAL;
  if (targetKcal < floor) {
    return `Manual target is below the ${Math.round(floor).toLocaleString('en-US')} kcal starter minimum.`;
  }
  if (maintenanceKcal != null && Number.isFinite(maintenanceKcal) && policy != null && policy.kcalPerKg > 0) {
    const impliedWeeklyKg = Math.abs(((targetKcal - maintenanceKcal) * 7) / policy.kcalPerKg);
    if (impliedWeeklyKg > policy.maxWeeklyRateKg + 0.01) {
      return `Manual target exceeds the ${policy.maxWeeklyRateKg.toFixed(1)} kg/wk (1% body weight) starter cap.`;
    }
  }
  return null;
}

/** Convert a [0, 1] horizontal track ratio to a snapped kcal value (with optional magnetic TDEE snap and guided clamp). */
export function ratioToSnappedKcal(
  ratio: number,
  min: number,
  max: number,
  step = RULER_STEP_KCAL,
  tdeeKcal?: number | null,
  clampBounds?: { minKcal: number; maxKcal: number } | null,
): number {
  const clampedRatio = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  const raw = min + clampedRatio * (max - min);
  const clampGuided = (value: number) =>
    clampBounds
      ? Math.min(clampBounds.maxKcal, Math.max(clampBounds.minKcal, value))
      : value;
  if (
    tdeeKcal != null &&
    Number.isFinite(tdeeKcal) &&
    tdeeKcal >= min &&
    tdeeKcal <= max &&
    Math.abs(raw - tdeeKcal) <= RULER_TDEE_SNAP_KCAL
  ) {
    return clampGuided(Math.round(tdeeKcal));
  }
  return clampGuided(snapKcalToStep(raw, step, min, max));
}

/** Derive GoalPeriod['mode'] from the unified slider position relative to TDEE. */
export function deriveGoalModeFromTarget(
  targetKcal: number | null,
  tdeeKcal: number | null,
  fallbackMode: GoalPeriod['mode'],
  observe = false,
): GoalPeriod['mode'] {
  if (observe) return 'observe';
  const nonObserveFallback: GoalPeriod['mode'] = fallbackMode === 'observe' ? 'maintain' : fallbackMode;
  if (targetKcal == null || !Number.isFinite(targetKcal) || tdeeKcal == null || !Number.isFinite(tdeeKcal)) {
    return nonObserveFallback;
  }
  const delta = targetKcal - tdeeKcal;
  if (Math.abs(delta) <= MAINTAIN_TOLERANCE_KCAL) return 'maintain';
  return delta < 0 ? 'lose' : 'gain';
}

export type DeltaBandTone = 'warning' | 'deficit' | 'surplus';

export interface DeltaBand {
  leftRatio: number;
  widthRatio: number;
  tone: DeltaBandTone;
}

/** Compute the shaded deficit/surplus/warning band between current target and TDEE. */
export function computeDeltaBand(
  targetKcal: number | null,
  tdeeKcal: number | null,
  min: number,
  max: number,
): DeltaBand | null {
  if (targetKcal == null || !Number.isFinite(targetKcal) || tdeeKcal == null || !Number.isFinite(tdeeKcal)) {
    return null;
  }
  const targetRatio = kcalToRatio(targetKcal, min, max);
  const tdeeRatio = kcalToRatio(tdeeKcal, min, max);
  const leftRatio = Math.min(targetRatio, tdeeRatio);
  const widthRatio = Math.abs(targetRatio - tdeeRatio);
  const tone: DeltaBandTone =
    targetKcal < RULER_FLOOR_KCAL ? 'warning' : targetKcal <= tdeeKcal ? 'deficit' : 'surplus';
  return { leftRatio, widthRatio, tone };
}

export type PaceTone = 'warning' | 'danger' | 'accent' | 'success' | 'muted';

export interface ThumbPaceBadge {
  text: string;
  tone: Exclude<PaceTone, 'muted'>;
}

/** Format the floating weekly pace badge directly above the unified slider thumb. */
export function formatThumbPace(
  targetKcal: number | null,
  tdeeKcal: number | null,
  weightUnit: 'kg' | 'lb',
): ThumbPaceBadge | null {
  if (targetKcal == null || !Number.isFinite(targetKcal) || tdeeKcal == null || !Number.isFinite(tdeeKcal)) {
    return null;
  }
  const deltaKcal = targetKcal - tdeeKcal;
  if (Math.abs(deltaKcal) <= MAINTAIN_TOLERANCE_KCAL) {
    return { text: `0.0 ${weightUnit}/wk`, tone: 'accent' };
  }
  const weeklyKg = (deltaKcal * 7) / KCAL_PER_KG;
  const weeklyValue = weightUnit === 'lb' ? weeklyKg * KG_TO_LB : weeklyKg;
  const sign = weeklyValue > 0 ? '+' : '−';
  const abs = Math.abs(weeklyValue).toFixed(1);
  const tone: ThumbPaceBadge['tone'] =
    targetKcal < RULER_FLOOR_KCAL ? 'warning' : deltaKcal < 0 ? 'danger' : 'success';
  return { text: `${sign}${abs} ${weightUnit}/wk`, tone };
}

export interface DeltaPaceSummary {
  text: string;
  tone: PaceTone;
}

/** Format the live daily deficit/surplus summary shown beneath the calorie target. */
export function formatDeltaPace(
  targetKcal: number | null,
  tdeeKcal: number | null,
  mode: GoalPeriod['mode'],
  energyUnit: 'kcal' | 'kJ',
): DeltaPaceSummary {
  if (mode === 'observe') {
    return { text: '', tone: 'muted' };
  }
  if (targetKcal != null && Number.isFinite(targetKcal) && tdeeKcal != null && Number.isFinite(tdeeKcal)) {
    const deltaKcal = targetKcal - tdeeKcal;
    if (Math.abs(deltaKcal) <= MAINTAIN_TOLERANCE_KCAL) {
      return { text: deltaKcal === 0 ? 'At maintenance' : 'Near maintenance', tone: 'accent' };
    }
    const displayDelta = Math.round(energyUnit === 'kJ' ? kcalToKj(deltaKcal) : deltaKcal);
    const absE = Math.abs(displayDelta).toLocaleString('en-US');
    const direction = deltaKcal < 0 ? 'deficit' : 'surplus';
    const tone: PaceTone =
      targetKcal < RULER_FLOOR_KCAL ? 'warning' : deltaKcal < 0 ? 'danger' : 'success';
    return {
      text: `${absE} ${energyUnit}/day ${direction}`,
      tone,
    };
  }
  if (targetKcal != null && Number.isFinite(targetKcal) && targetKcal < RULER_FLOOR_KCAL) {
    const floorDisplay =
      energyUnit === 'kJ'
        ? `${Math.round(kcalToKj(RULER_FLOOR_KCAL)).toLocaleString('en-US')} kJ`
        : `${RULER_FLOOR_KCAL.toLocaleString('en-US')} kcal`;
    return { text: `Below ${floorDisplay} floor`, tone: 'warning' };
  }
  return { text: '', tone: 'muted' };
}

/**
 * Evidence-based macronutrient preset splits (% of total energy):
 * - Balanced: 20P / 50C / 30F (IOM AMDR / USDA / NHS general health baseline)
 * - High protein: 30P / 45C / 25F (ISSN / Morton et al. 2018; muscle retention & satiety within AMDR)
 * - Low carb: 25P / 20C / 55F (ADA / Feinman clinical low-carb <26% energy from carbs)
 * - Keto: 20P / 5C / 75F (Standard ketogenic split with carbs capped at <=50 g/day)
 * - Endurance: 20P / 60C / 20F (ACSM / ISSN aerobic fueling; 60% carbs, 20% essential fat floor)
 */
export const MACRO_PRESETS = [
  { id: 'balanced', label: 'Balanced', proteinPct: 20, carbsPct: 50, fatPct: 30 },
  { id: 'high_protein', label: 'High protein', proteinPct: 30, carbsPct: 45, fatPct: 25 },
  { id: 'low_carb', label: 'Low carb', proteinPct: 25, carbsPct: 20, fatPct: 55 },
  { id: 'keto', label: 'Keto', proteinPct: 20, carbsPct: 5, fatPct: 75 },
  { id: 'endurance', label: 'Endurance', proteinPct: 20, carbsPct: 60, fatPct: 20 },
] as const;

export const KETO_MAX_CARBS_G = 50;

export type MacroPreset = (typeof MACRO_PRESETS)[number];

interface MacroPresetGrams {
  proteinG: number;
  carbsG: number;
  fatG: number;
  fiberG: number;
}

/**
 * Compute daily macro gram targets from a calorie budget and preset split (4P : 4C : 9F).
 * Reconciles integer rounding against `targetKcal` so macro energy closely matches the calorie target.
 * Keto caps carbs at 50 g/day and shifts remaining energy to fat.
 * Fiber follows the IOM 14 g / 1,000 kcal guideline (clamped to [20, 45] g) and stays below total carbs.
 */
export function computeMacroPresetGrams(targetKcal: number, preset: MacroPreset): MacroPresetGrams {
  const proteinG = Math.max(1, Math.round((targetKcal * (preset.proteinPct / 100)) / 4));
  let carbsG: number;
  let fatG: number;

  if (preset.id === 'keto') {
    const rawCarbsG = Math.max(1, Math.round((targetKcal * (preset.carbsPct / 100)) / 4));
    carbsG = Math.min(KETO_MAX_CARBS_G, rawCarbsG);
    fatG = Math.max(1, Math.round((targetKcal - proteinG * 4 - carbsG * 4) / 9));
  } else {
    fatG = Math.max(1, Math.round((targetKcal * (preset.fatPct / 100)) / 9));
    carbsG = Math.max(1, Math.round((targetKcal - proteinG * 4 - fatG * 9) / 4));
  }

  const standardFiber = Math.min(45, Math.max(20, Math.round((targetKcal / 1000) * 14)));
  const fiberG =
    preset.id === 'keto'
      ? Math.min(carbsG, Math.min(20, Math.max(10, Math.round(carbsG * 0.6))))
      : Math.min(carbsG, standardFiber);
  return { proteinG, carbsG, fatG, fiberG };
}

export interface MacroBreakdown {
  proteinPct: number;
  carbsPct: number;
  fatPct: number;
  totalKcal: number | null;
}

/** Compute 4P : 4C : 9F macro energy shares and total kcal. */
export function computeMacroBreakdown(
  proteinG: number | null,
  carbsG: number | null,
  fatG: number | null,
): MacroBreakdown {
  const hasAny =
    (proteinG != null && Number.isFinite(proteinG) && proteinG > 0) ||
    (carbsG != null && Number.isFinite(carbsG) && carbsG > 0) ||
    (fatG != null && Number.isFinite(fatG) && fatG > 0);
  if (!hasAny) {
    return { proteinPct: 0, carbsPct: 0, fatPct: 0, totalKcal: null };
  }
  const pKcal = proteinG != null && Number.isFinite(proteinG) ? Math.max(0, proteinG) * 4 : 0;
  const cKcal = carbsG != null && Number.isFinite(carbsG) ? Math.max(0, carbsG) * 4 : 0;
  const fKcal = fatG != null && Number.isFinite(fatG) ? Math.max(0, fatG) * 9 : 0;
  const totalKcal = pKcal + cKcal + fKcal;
  if (totalKcal <= 0) {
    return { proteinPct: 0, carbsPct: 0, fatPct: 0, totalKcal: null };
  }
  return {
    proteinPct: Math.round((pKcal / totalKcal) * 100),
    carbsPct: Math.round((cKcal / totalKcal) * 100),
    fatPct: Math.round((fKcal / totalKcal) * 100),
    totalKcal,
  };
}

/** Nudge a string-backed gram field by delta (default ±5g) and clamp to [min, max]. */
export function nudgeMacroGrams(current: string, delta: number, min = 0, max = 999): string {
  const parsed = current.trim() ? Number(current) : 0;
  const base = Number.isFinite(parsed) ? parsed : 0;
  const next = Math.min(max, Math.max(min, base + delta));
  const rounded = Math.round(next * 10) / 10;
  return String(rounded);
}

/** Immutably swap an item at `index` with its neighbor at `index + direction`. */
export function moveListItem<T>(items: readonly T[], index: number, direction: -1 | 1): T[] {
  const target = index + direction;
  if (index < 0 || index >= items.length || target < 0 || target >= items.length) {
    return [...items];
  }
  const copy = [...items];
  const current = copy[index]!;
  const neighbor = copy[target]!;
  copy[index] = neighbor;
  copy[target] = current;
  return copy;
}

export type MealSectionsValidation =
  | { ok: true; sections: string[] }
  | { ok: false; error: string };

/** Validate and trim meal section names: at least 1, non-empty, unique (case-sensitive match with controller). */
export function validateMealSections(meals: readonly string[]): MealSectionsValidation {
  if (meals.length === 0) {
    return { ok: false, error: 'Keep at least one meal slot' };
  }
  const sections = meals.map(meal => meal.trim());
  if (sections.some(meal => !meal)) {
    return { ok: false, error: 'Give each meal section a unique, non-empty name' };
  }
  if (new Set(sections).size !== sections.length) {
    return { ok: false, error: 'Give each meal section a unique, non-empty name' };
  }
  return { ok: true, sections };
}

const DEFAULT_EXTRA_MEAL_SLOTS = ['Pre-workout', 'Afternoon', 'Evening', 'Late snack'] as const;

/** Pick a sensible unique default label when adding a new meal slot. */
export function nextMealSlotName(existing: readonly string[]): string {
  const taken = new Set(existing.map(item => item.trim().toLowerCase()));
  for (const candidate of DEFAULT_EXTRA_MEAL_SLOTS) {
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  let index = existing.length + 1;
  while (taken.has(`meal ${index}`)) index += 1;
  return `Meal ${index}`;
}

export interface PackLadderSummary {
  activeCount: number;
  totalFoods: number;
  maxFoods: number;
}

/** Summarize enabled+mounted packs for the Search Priority Ladder header and bar normalization. */
export function computePackLadderStats(
  packs: readonly { enabled: boolean; mounted: boolean; foodCount: number | null }[],
): PackLadderSummary {
  let activeCount = 0;
  let totalFoods = 0;
  let maxFoods = 0;
  for (const pack of packs) {
    const count = pack.foodCount != null && Number.isFinite(pack.foodCount) && pack.foodCount > 0 ? pack.foodCount : 0;
    if (count > maxFoods) maxFoods = count;
    if (pack.enabled && pack.mounted) {
      activeCount += 1;
      totalFoods += count;
    }
  }
  return { activeCount, totalFoods, maxFoods };
}

/** Normalize a pack's food count to a visual bar width ratio in [0.06, 1] (or 0 if empty). */
export function computePackBarRatio(foodCount: number | null, maxFoods: number): number {
  if (foodCount == null || !Number.isFinite(foodCount) || foodCount <= 0 || maxFoods <= 0) {
    return 0;
  }
  return Math.min(1, Math.max(0.06, foodCount / maxFoods));
}

/** Format large food counts compactly (e.g. 48240 -> "48.2k", 840 -> "840"). */
export function formatCompactCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count >= 1000) {
    const k = count / 1000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return Math.round(count).toLocaleString('en-US');
}

/** Safely extract a displayable host label from a catalog manifest URL. */
export function hostLabel(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}
