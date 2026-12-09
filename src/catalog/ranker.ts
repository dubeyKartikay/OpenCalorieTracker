import type { PrepState } from '../domain';
import { calorieMatchTier, compareCalorieFoods, defaultServingKcal, parseCalorieQuery, type EnergyUnit } from './calorieQuery';
import type { SearchCandidate } from './types';

const ASCII_ONLY = /^[\x00-\x7F]*$/;
const ASCII_TOKEN_RE = /[a-z0-9]+/g;

export function normalizeSearchText(value: string): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  if (ASCII_ONLY.test(value)) {
    return value.toLowerCase().match(ASCII_TOKEN_RE)?.join(' ') ?? '';
  }
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ') ?? '';
}
export function queryTokens(query: string): string[] { return normalizeSearchText(query).split(' ').filter(Boolean); }
export function matchTierNormalized(name: string, needle: string, needleTokens: readonly string[]): SearchCandidate['matchTier'] {
  if (!needle) return 3;
  const normalized = normalizeSearchText(name);
  if (normalized === needle) return 0;
  if (normalized.startsWith(needle)) return 1;
  const words = normalized ? normalized.split(' ') : [];
  if (needleTokens.every((token) => words.some((word) => word.startsWith(token)))) return 2;
  return 3;
}
export function matchTier(name: string, query: string): SearchCandidate['matchTier'] {
  const needle = normalizeSearchText(query);
  if (!needle) return 3;
  return matchTierNormalized(name, needle, needle.split(' '));
}
export function preferredPreparation(query: string, explicit?: PrepState): PrepState | undefined {
  return explicit ?? (queryTokens(query).find((token) => ['raw', 'cooked', 'prepared'].includes(token)) as PrepState | undefined);
}
export function rankCandidates(
  candidates: readonly SearchCandidate[],
  query: string,
  preferredPrepState?: PrepState,
  options?: { energyUnit?: EnergyUnit; allowCalorieMatch?: boolean },
): SearchCandidate[] {
  const calorieQuery = options?.allowCalorieMatch === false ? null : parseCalorieQuery(query, options?.energyUnit);
  if (calorieQuery) {
    return candidates.map((candidate) => ({
      ...candidate,
      matchTier: calorieMatchTier(defaultServingKcal(candidate.food), calorieQuery),
      prepStateMatch: false,
    })).sort((a, b) =>
      Number(a.bucket === 'database') - Number(b.bucket === 'database') ||
      compareCalorieFoods(a.food, b.food, calorieQuery) ||
      a.packPriority - b.packPriority || a.withinPackRank - b.withinPackRank ||
      (a.food.source_pack_id ?? '').localeCompare(b.food.source_pack_id ?? '') || a.food.id.localeCompare(b.food.id));
  }
  const prep = preferredPreparation(query, preferredPrepState);
  return candidates.map((candidate) => ({
    ...candidate,
    matchTier: Math.min(matchTier(candidate.food.name, query), candidate.matchedAlias === null ? 3 : matchTier(candidate.matchedAlias, query)) as SearchCandidate['matchTier'],
    prepStateMatch: prep !== undefined && candidate.food.prep_state === prep,
  })).sort((a, b) =>
    Number(a.bucket === 'database') - Number(b.bucket === 'database') ||
    a.matchTier - b.matchTier || Number(b.prepStateMatch) - Number(a.prepStateMatch) ||
    a.packPriority - b.packPriority || a.withinPackRank - b.withinPackRank ||
    (a.food.source_pack_id ?? '').localeCompare(b.food.source_pack_id ?? '') || a.food.id.localeCompare(b.food.id));
}

export function mergeFoodUnits(base: import('../domain').FoodUnit[], personal: import('../domain').FoodUnit[]): import('../domain').FoodUnit[] {
  return [...new Map([...base, ...personal].map((unit) => [unit.label, unit])).values()];
}
