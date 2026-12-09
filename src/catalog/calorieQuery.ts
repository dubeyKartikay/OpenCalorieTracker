import { kjToKcal } from '../domain';
import type { FoodRecord } from '../domain';
import type { SearchCandidate } from './types';

export type EnergyUnit = 'kcal' | 'kJ';

export interface CalorieQuery {
  /** Target energy in canonical kcal (midpoint when a range was entered). */
  targetKcal: number;
  /** Inclusive lower bound in canonical kcal. */
  minKcal: number;
  /** Inclusive upper bound in canonical kcal. */
  maxKcal: number;
  /** True when the user entered an explicit range such as "300-400". */
  isRange: boolean;
  /** Unit the user typed explicitly, or the fallback defaultUnit. */
  unit: EnergyUnit;
}

const MAX_QUERY_KCAL = 20000;
const SINGLE_CALORIE_PATTERN = /^~?\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(kcal|kcals|cal|cals|calorie|calories|kj)?$/i;
const RANGE_CALORIE_PATTERN = /^(\d+(?:,\d{3})*(?:\.\d+)?)\s*[-–—]\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(kcal|kcals|cal|cals|calorie|calories|kj)?$/i;

function resolveUnit(rawUnit: string | undefined, defaultUnit: EnergyUnit): EnergyUnit {
  if (!rawUnit) return defaultUnit;
  return rawUnit.toLowerCase() === 'kj' ? 'kJ' : 'kcal';
}

function toKcal(value: number, unit: EnergyUnit): number {
  return unit === 'kJ' ? kjToKcal(value) : value;
}

function parseNumber(raw: string): number {
  return Number(raw.replace(/,/g, ''));
}

export function calorieSearchToleranceKcal(targetKcal: number): number {
  if (targetKcal === 0) return 5;
  const smallFloor = Math.min(25, Math.max(5, targetKcal * 0.5));
  return Math.min(150, Math.max(smallFloor, targetKcal * 0.1));
}

/**
 * Recognizes calorie search queries such as "300", "300 kcal", "300 cal",
 * "~450", "1200 kJ", or ranges like "300-400" / "300-400 kcal".
 */
export function parseCalorieQuery(raw: string, defaultUnit: EnergyUnit = 'kcal'): CalorieQuery | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const single = SINGLE_CALORIE_PATTERN.exec(trimmed);
  if (single) {
    const value = parseNumber(single[1]!);
    if (!Number.isFinite(value) || value < 0) return null;
    const unit = resolveUnit(single[2], defaultUnit);
    const targetKcal = toKcal(value, unit);
    if (!Number.isFinite(targetKcal) || targetKcal > MAX_QUERY_KCAL) return null;
    const tolerance = calorieSearchToleranceKcal(targetKcal);
    return {
      targetKcal,
      minKcal: Math.max(0, targetKcal - tolerance),
      maxKcal: targetKcal + tolerance,
      isRange: false,
      unit,
    };
  }

  const range = RANGE_CALORIE_PATTERN.exec(trimmed);
  if (range) {
    const rawMin = parseNumber(range[1]!);
    const rawMax = parseNumber(range[2]!);
    if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax) || rawMin < 0 || rawMax < rawMin) return null;
    const unit = resolveUnit(range[3], defaultUnit);
    const minKcal = toKcal(rawMin, unit);
    const maxKcal = toKcal(rawMax, unit);
    if (!Number.isFinite(minKcal) || !Number.isFinite(maxKcal) || maxKcal > MAX_QUERY_KCAL) return null;
    return {
      targetKcal: (minKcal + maxKcal) / 2,
      minKcal,
      maxKcal,
      isRange: true,
      unit,
    };
  }

  return null;
}

/** Default-serving energy in canonical kcal, matching `calculateNutrition(food, defaultQuantity(food)).kcal`. */
export function defaultServingKcal(food: FoodRecord): number {
  if (food.basis === 'per_serving') return food.nutrients.kcal;
  if (food.basis === 'per_100ml') {
    const ml = food.serving_ml !== null && food.serving_ml > 0 ? food.serving_ml : 100;
    return (food.nutrients.kcal * ml) / 100;
  }
  const g = food.serving_g !== null && food.serving_g > 0 ? food.serving_g : 100;
  return (food.nutrients.kcal * g) / 100;
}

export function calorieMatchTier(kcal: number, query: CalorieQuery): SearchCandidate['matchTier'] {
  if (query.isRange) {
    return kcal >= query.minKcal && kcal <= query.maxKcal ? 0 : 3;
  }
  const diff = Math.abs(kcal - query.targetKcal);
  if (diff <= 0.5 || Math.round(kcal) === Math.round(query.targetKcal)) return 0;
  if (diff <= Math.max(10, query.targetKcal * 0.05)) return 1;
  if (kcal >= query.minKcal && kcal <= query.maxKcal) return 2;
  return 3;
}

export function compareCalorieFoods(a: FoodRecord, b: FoodRecord, query: CalorieQuery): number {
  const kcalA = defaultServingKcal(a);
  const kcalB = defaultServingKcal(b);
  if (query.isRange) {
    const quantA = Math.round(kcalA * 1e6);
    const quantB = Math.round(kcalB * 1e6);
    if (quantA !== quantB) return quantA - quantB;
  } else {
    const diffA = Math.round(Math.abs(kcalA - query.targetKcal) * 1e6);
    const diffB = Math.round(Math.abs(kcalB - query.targetKcal) * 1e6);
    if (diffA !== diffB) return diffA - diffB;
  }
  const aIsMeal = !a.source_pack_id && (a.id.startsWith('meal:') || a.id.startsWith('recipe:'));
  const bIsMeal = !b.source_pack_id && (b.id.startsWith('meal:') || b.id.startsWith('recipe:'));
  if (aIsMeal !== bIsMeal) return Number(bIsMeal) - Number(aIsMeal);
  return 0;
}
