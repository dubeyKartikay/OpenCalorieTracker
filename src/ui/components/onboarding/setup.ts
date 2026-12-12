import type { GoalPeriod, TargetEstimate, TargetInputs } from '../../../domain';
import { KG_TO_LB } from '../settings/settingsMath';

export type Mode = GoalPeriod['mode'];
export type Macros = Pick<GoalPeriod, 'protein_g' | 'carbs_g' | 'fat_g' | 'fiber_g'>;
export type NumericField = 'ageYears' | 'heightCm' | 'weightKg' | 'energy' | keyof Macros;
// Clearing a field must leave it empty until the user explicitly restores the estimate.
export type TargetInput = 'estimate' | number | null;

export function parseEntry(field: NumericField, draft: string): number | null {
  if (!draft.trim()) return null;
  const value = Number(draft);
  if (!Number.isFinite(value) || value < 0) return null;
  if (field === 'ageYears') return Number.isInteger(value) && value >= 18 && value <= 120 ? value : null;
  if (field === 'energy') return Number.isInteger(value) && value > 0 ? value : null;
  if (field === 'heightCm' || field === 'weightKg') return value > 0 ? value : null;
  return value;
}

export function resolveTarget(input: TargetInput, estimate: TargetEstimate | null) {
  return input === 'estimate' ? estimate?.targetKcal ?? null : input;
}
export const emptyMacros: Macros = { protein_g: null, carbs_g: null, fat_g: null, fiber_g: null };
export const goals = {
  lose: 'Lose weight',
  maintain: 'Maintain weight',
  gain: 'Gain weight',
  observe: 'Log without targets',
} as const;

export const activityLevels = [
  { value: 1.2, label: 'Low' },
  { value: 1.375, label: 'Light' },
  { value: 1.55, label: 'Moderate' },
  { value: 1.725, label: 'High' },
] as const;

export const coefficients = [
  { value: 5, label: 'Male' },
  { value: -161, label: 'Female' },
  { value: -78, label: 'Midpoint' },
] as const;

export interface Details {
  ageYears: number | null;
  heightCm: number | null;
  weightKg: number | null;
  equationCoefficient: TargetInputs['equationCoefficient'] | null;
  activityFactor: number | null;
  weeklyRateKg: number;
}

export const initialDetails: Details = {
  ageYears: null, heightCm: null, weightKg: null, equationCoefficient: null, activityFactor: null, weeklyRateKg: 0.4,
};

export function displayWeight(kg: number, unit: 'kg' | 'lb') {
  return unit === 'lb' ? kg * KG_TO_LB : kg;
}

export function previewTarget(
  adult: boolean, mode: Mode | null, details: Details, estimate: (input: TargetInputs) => TargetEstimate,
): { estimate: TargetEstimate | null; error: string | null } {
  const { ageYears, heightCm, weightKg, equationCoefficient, activityFactor, weeklyRateKg } = details;
  const activity = activityLevels.find(level => level.value === activityFactor);
  if (!adult || !mode || mode === 'observe' || ageYears === null || ageYears < 18 || heightCm === null ||
    weightKg === null || equationCoefficient === null || !activity) return { estimate: null, error: null };
  try {
    return {
      estimate: estimate({
        adultConfirmed: true, mode, ageYears, heightCm, weightKg, equationCoefficient,
        activityAssumption: activity.label, activityFactor: activity.value,
        weeklyRateKg: mode === 'maintain' ? 0 : weeklyRateKg,
      }),
      error: null,
    };
  } catch (error) {
    return { estimate: null, error: error instanceof Error ? error.message : String(error) };
  }
}

export function onboardingGoal(adult: boolean, mode: Mode | null, targetKcal: number | null, macros: Macros) {
  if (!adult || mode === null) return null;
  if (mode === 'observe') return { mode, target_kcal: null, ...emptyMacros };
  if (targetKcal === null || !Number.isFinite(targetKcal) || targetKcal <= 0) return null;
  return { mode, target_kcal: targetKcal, ...macros };
}
