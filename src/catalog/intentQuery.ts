import { calculateNutrition, kjToKcal } from '../domain';
import type { FoodRecord, Quantity } from '../domain';
import { defaultServingKcal, type EnergyUnit } from './calorieQuery';
import { resolveRequestedPortionForFood } from './quantityQuery';

export type NutrientSortKey = 'protein_desc' | 'carbs_asc' | 'serving_kcal_asc' | 'fiber_desc' | 'sugar_asc';

export interface NutrientIntentQuery {
  /** Remaining free-text food query after stripping intent clauses (may be empty). */
  residualQuery: string;
  /** Original intent clause text preserved for displaying corrected queries cleanly. */
  intentClauses: string[];
  minProteinG?: number;
  maxCarbsG?: number;
  maxSugarG?: number;
  minFiberG?: number;
  maxServingKcal?: number;
  /** True for strict `<` / `under` / `below` / `less than` comparisons; false for inclusive `low calorie`. */
  maxServingKcalExclusive?: boolean;
  sortBy: NutrientSortKey;
}

const MAX_INTENT_KCAL = 20000;
/**
 * Matches "<200 kcal", "< 200", "under 1,000 kcal", "below 300 cal", "less than 150".
 * Explicitly rejects non-energy trailing units like "under 200 grams" / "under 200  grams" / "under 200 ml".
 */
const UNDER_KCAL_RE = /(?:^|\s)(?:(?:under|below|less\s+than)\s+|<\s*)(\d+(?:,\d{3})*(?:\.\d+)?)(?:\s*(kcal|kcals|cal|cals|calorie|calories|kj)\b)?(?=$|[,.;:!?]*(?:\s|$))(?!\s+(?:g|gm|gms|gram|grams|kg|mg|ml|l|oz|lb|lbs|cup|cups|tbsp|tsp)\b)/i;
const HIGH_PROTEIN_RE = /\b(?:high[- ]protein|protein[- ]rich)\b/i;
const LOW_CARB_RE = /\b(?:low[- ]carb|low[- ]carbs|keto)\b/i;
const LOW_CAL_RE = /\b(?:low[- ]cal|low[- ]calorie|low[- ]calories)\b/i;
const SUGAR_FREE_RE = /\b(?:sugar[- ]free|no[- ]sugar|zero[- ]sugar)\b/i;
const LOW_SUGAR_RE = /\b(?:low[- ]sugar)\b/i;
const HIGH_FIBER_RE = /\b(?:high[- ]fiber|high[- ]fibre|fiber[- ]rich|fibre[- ]rich)\b/i;

/**
 * Structured zero-ML intent parser for nutritional queries such as:
 * - "high protein", "high protein paneer", "low carb breakfast"
 * - "under 200 kcal", "chicken <250 kcal", "under 1,000 kcal", "sugar free", "high fiber"
 */
export function parseNutrientIntentQuery(raw: string, defaultUnit: EnergyUnit = 'kcal'): NutrientIntentQuery | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let text = trimmed;
  let matched = false;
  const intentClauses: string[] = [];
  let minProteinG: number | undefined;
  let maxCarbsG: number | undefined;
  let maxSugarG: number | undefined;
  let minFiberG: number | undefined;
  let maxServingKcal: number | undefined;
  let maxServingKcalExclusive = false;
  let sortBy: NutrientSortKey | undefined;

  const underMatch = UNDER_KCAL_RE.exec(text);
  if (underMatch) {
    const num = Number(underMatch[1]!.replace(/,/g, ''));
    if (Number.isFinite(num) && num > 0) {
      const explicitUnit = underMatch[2]?.toLowerCase();
      const isKj = explicitUnit === 'kj' || (!explicitUnit && defaultUnit === 'kJ');
      const kcal = isKj ? kjToKcal(num) : num;
      if (Number.isFinite(kcal) && kcal <= MAX_INTENT_KCAL) {
        maxServingKcal = kcal;
        maxServingKcalExclusive = true;
        intentClauses.push(underMatch[0].trim());
        text = text.replace(underMatch[0], ' ');
        matched = true;
        sortBy ??= 'serving_kcal_asc';
      }
    }
  }

  const consume = (re: RegExp, apply: () => void) => {
    const m = re.exec(text);
    if (!m) return;
    intentClauses.push(m[0].trim());
    text = text.replace(m[0], ' ');
    matched = true;
    apply();
  };

  consume(HIGH_PROTEIN_RE, () => { minProteinG = 15; sortBy = 'protein_desc'; });
  consume(LOW_CARB_RE, () => { maxCarbsG = 10; sortBy ??= 'carbs_asc'; });
  consume(LOW_CAL_RE, () => {
    if (maxServingKcal === undefined || 150 < maxServingKcal) {
      maxServingKcal = 150;
      maxServingKcalExclusive = false;
    }
    sortBy ??= 'serving_kcal_asc';
  });
  if (SUGAR_FREE_RE.test(text)) {
    consume(SUGAR_FREE_RE, () => { maxSugarG = 1; sortBy ??= 'sugar_asc'; });
  } else {
    consume(LOW_SUGAR_RE, () => { maxSugarG = 5; sortBy ??= 'sugar_asc'; });
  }
  consume(HIGH_FIBER_RE, () => { minFiberG = 5; sortBy ??= 'fiber_desc'; });

  if (!matched || !sortBy) return null;

  const residualQuery = text.replace(/^[\s,.;:!?]+|[\s,.;:!?]+$/g, '').replace(/\s+/g, ' ').trim();
  return {
    residualQuery,
    intentClauses,
    ...(minProteinG !== undefined ? { minProteinG } : {}),
    ...(maxCarbsG !== undefined ? { maxCarbsG } : {}),
    ...(maxSugarG !== undefined ? { maxSugarG } : {}),
    ...(minFiberG !== undefined ? { minFiberG } : {}),
    ...(maxServingKcal !== undefined ? { maxServingKcal } : {}),
    ...(maxServingKcalExclusive ? { maxServingKcalExclusive: true } : {}),
    sortBy,
  };
}

const KCAL_COMPARE_EPS = 1e-6;
const quantizeKcal = (kcal: number): number => Math.round(kcal * 1e6);

export function effectiveServingKcal(food: FoodRecord, requestedQuantity?: Quantity | null): number {
  const resolved = resolveRequestedPortionForFood(food, requestedQuantity);
  if (resolved) {
    try {
      return calculateNutrition(food, resolved).kcal;
    } catch {
      /* fall through to default serving */
    }
  }
  return defaultServingKcal(food);
}

export function matchesNutrientIntent(
  food: FoodRecord,
  intent: NutrientIntentQuery,
  requestedQuantity?: Quantity | null,
): boolean {
  const n = food.nutrients;
  if (intent.minProteinG !== undefined && n.protein_g < intent.minProteinG) return false;
  if (intent.maxCarbsG !== undefined && n.carbs_g > intent.maxCarbsG) return false;
  if (intent.maxSugarG !== undefined && (n.sugar_g === null || n.sugar_g > intent.maxSugarG)) return false;
  if (intent.minFiberG !== undefined && (n.fiber_g === null || n.fiber_g < intent.minFiberG)) return false;
  if (intent.maxServingKcal !== undefined) {
    const kcal = effectiveServingKcal(food, requestedQuantity);
    if (
      intent.maxServingKcalExclusive
        ? kcal >= intent.maxServingKcal - KCAL_COMPARE_EPS
        : kcal > intent.maxServingKcal + KCAL_COMPARE_EPS
    ) {
      return false;
    }
  }
  return true;
}

export function compareByNutrientIntent(
  a: FoodRecord,
  b: FoodRecord,
  sortBy: NutrientSortKey,
  requestedQuantity?: Quantity | null,
): number {
  const kcalDiff = () =>
    quantizeKcal(effectiveServingKcal(a, requestedQuantity)) - quantizeKcal(effectiveServingKcal(b, requestedQuantity));
  switch (sortBy) {
    case 'protein_desc':
      return b.nutrients.protein_g - a.nutrients.protein_g || kcalDiff();
    case 'carbs_asc':
      return a.nutrients.carbs_g - b.nutrients.carbs_g || b.nutrients.protein_g - a.nutrients.protein_g;
    case 'serving_kcal_asc':
      return kcalDiff() || b.nutrients.protein_g - a.nutrients.protein_g;
    case 'fiber_desc':
      return (b.nutrients.fiber_g ?? -1) - (a.nutrients.fiber_g ?? -1) || kcalDiff();
    case 'sugar_asc':
      return (a.nutrients.sugar_g ?? Number.POSITIVE_INFINITY) - (b.nutrients.sugar_g ?? Number.POSITIVE_INFINITY) || kcalDiff();
  }
}
