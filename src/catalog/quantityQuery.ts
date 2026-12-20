import { resolveQuantityToBasis } from '../domain';
import type { FoodRecord, Quantity } from '../domain';
import { queryTokens } from './fuzzyVocab';

export interface ParsedQuantityQuery {
  /** Normalized serving quantity requested by the user (e.g. `{ amount: 30, unit: 'g' }`). */
  quantity: Quantity;
  /** Original quantity phrase as typed (used to preserve prefix/suffix in corrected query labels). */
  rawQuantityText: string;
  /** Remaining food query text with the serving specification removed. */
  residualQuery: string;
  /** Whether the serving appeared before or after the food name. */
  position: 'leading' | 'trailing';
}

const MAX_REQUESTED_AMOUNT = 100_000;

interface NormalizedUnitSpec {
  unit: string;
  multiplier: number;
}

const UNIT_MAP: Record<string, NormalizedUnitSpec> = {
  g: { unit: 'g', multiplier: 1 },
  gm: { unit: 'g', multiplier: 1 },
  gms: { unit: 'g', multiplier: 1 },
  gram: { unit: 'g', multiplier: 1 },
  grams: { unit: 'g', multiplier: 1 },
  kg: { unit: 'g', multiplier: 1000 },
  kilogram: { unit: 'g', multiplier: 1000 },
  kilograms: { unit: 'g', multiplier: 1000 },
  oz: { unit: 'oz', multiplier: 1 },
  ounce: { unit: 'oz', multiplier: 1 },
  ounces: { unit: 'oz', multiplier: 1 },
  lb: { unit: 'oz', multiplier: 16 },
  lbs: { unit: 'oz', multiplier: 16 },
  pound: { unit: 'oz', multiplier: 16 },
  pounds: { unit: 'oz', multiplier: 16 },
  ml: { unit: 'ml', multiplier: 1 },
  milliliter: { unit: 'ml', multiplier: 1 },
  milliliters: { unit: 'ml', multiplier: 1 },
  millilitre: { unit: 'ml', multiplier: 1 },
  millilitres: { unit: 'ml', multiplier: 1 },
  l: { unit: 'ml', multiplier: 1000 },
  liter: { unit: 'ml', multiplier: 1000 },
  liters: { unit: 'ml', multiplier: 1000 },
  litre: { unit: 'ml', multiplier: 1000 },
  litres: { unit: 'ml', multiplier: 1000 },
  serving: { unit: 'serving', multiplier: 1 },
  servings: { unit: 'serving', multiplier: 1 },
  cup: { unit: 'cup', multiplier: 1 },
  cups: { unit: 'cup', multiplier: 1 },
  bowl: { unit: 'bowl', multiplier: 1 },
  bowls: { unit: 'bowl', multiplier: 1 },
  tbsp: { unit: 'tbsp', multiplier: 1 },
  tablespoon: { unit: 'tbsp', multiplier: 1 },
  tablespoons: { unit: 'tbsp', multiplier: 1 },
  tsp: { unit: 'tsp', multiplier: 1 },
  teaspoon: { unit: 'tsp', multiplier: 1 },
  teaspoons: { unit: 'tsp', multiplier: 1 },
  slice: { unit: 'slice', multiplier: 1 },
  slices: { unit: 'slice', multiplier: 1 },
  piece: { unit: 'piece', multiplier: 1 },
  pieces: { unit: 'piece', multiplier: 1 },
  pcs: { unit: 'piece', multiplier: 1 },
  plate: { unit: 'plate', multiplier: 1 },
  plates: { unit: 'plate', multiplier: 1 },
  glass: { unit: 'glass', multiplier: 1 },
  glasses: { unit: 'glass', multiplier: 1 },
  katori: { unit: 'katori', multiplier: 1 },
  katoris: { unit: 'katori', multiplier: 1 },
  scoop: { unit: 'scoop', multiplier: 1 },
  scoops: { unit: 'scoop', multiplier: 1 },
  bar: { unit: 'bar', multiplier: 1 },
  bars: { unit: 'bar', multiplier: 1 },
  pack: { unit: 'pack', multiplier: 1 },
  packs: { unit: 'pack', multiplier: 1 },
  packet: { unit: 'packet', multiplier: 1 },
  packets: { unit: 'packet', multiplier: 1 },
  can: { unit: 'can', multiplier: 1 },
  cans: { unit: 'can', multiplier: 1 },
  bottle: { unit: 'bottle', multiplier: 1 },
  bottles: { unit: 'bottle', multiplier: 1 },
  cube: { unit: 'cube', multiplier: 1 },
  cubes: { unit: 'cube', multiplier: 1 },
  square: { unit: 'square', multiplier: 1 },
  squares: { unit: 'square', multiplier: 1 },
};

const UNIT_PATTERN = Object.keys(UNIT_MAP)
  .sort((a, b) => b.length - a.length)
  .join('|');

const LEADING_QTY_RE = new RegExp(
  `^(\\d+(?:\\.\\d+)?)\\s*(${UNIT_PATTERN})(?=$|[\\s,.;:!?])(?:\\s+of\\b)?\\s+(.+)$`,
  'i',
);

const TRAILING_QTY_RE = new RegExp(
  `^(.+?)\\s+(\\d+(?:\\.\\d+)?)\\s*(${UNIT_PATTERN})[\\s,.;:!?]*$`,
  'i',
);

const COMPARATOR_SUFFIX_RE = /(?:^|\s)(?:under|below|less\s+than|over|above|more\s+than|<|>|<=|>=)$/i;

function normalizeParsedQuantity(rawAmount: string, rawUnit: string): Quantity | null {
  const numeric = Number(rawAmount);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const spec = UNIT_MAP[rawUnit.toLowerCase()];
  if (!spec) return null;
  const amount = Math.round(numeric * spec.multiplier * 10_000) / 10_000;
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_REQUESTED_AMOUNT) return null;
  return { amount, unit: spec.unit };
}

function cleanResidual(raw: string): string {
  return raw.replace(/^[\s,.;:!?-]+|[\s,.;:!?-]+$/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Extracts a leading or trailing serving specification from a food search query
 * (e.g. `"30 g Cadbury Dairy Milk"`, `"30g Cadbury Dairy Milk"`, `"Cadbury Dairy Milk 30 g"`).
 * Returns `null` when no valid serving + food query pair is present.
 */
export function parseQuantityQuery(raw: string): ParsedQuantityQuery | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const leading = LEADING_QTY_RE.exec(trimmed);
  if (leading) {
    const quantity = normalizeParsedQuantity(leading[1]!, leading[2]!);
    const residualQuery = cleanResidual(leading[3]!);
    if (quantity && residualQuery && queryTokens(residualQuery).length > 0) {
      const rawQuantityText = `${leading[1]} ${leading[2]}`.replace(/\s+/g, ' ').trim();
      return { quantity, rawQuantityText, residualQuery, position: 'leading' };
    }
  }

  const trailing = TRAILING_QTY_RE.exec(trimmed);
  if (trailing) {
    const prefixRaw = trailing[1]!.trim();
    if (!COMPARATOR_SUFFIX_RE.test(prefixRaw)) {
      const quantity = normalizeParsedQuantity(trailing[2]!, trailing[3]!);
      const residualQuery = cleanResidual(prefixRaw);
      if (quantity && residualQuery && queryTokens(residualQuery).length > 0) {
        const rawQuantityText = `${trailing[2]} ${trailing[3]}`.replace(/\s+/g, ' ').trim();
        return { quantity, rawQuantityText, residualQuery, position: 'trailing' };
      }
    }
  }

  return null;
}

const MEASUREMENT_ANNOTATION_RE = /\s*\(\s*\d+(?:\.\d+)?\s*(?:g|gm|gms|gram|grams|kg|ml|l|oz|lb|lbs)\s*\)\s*$/i;

function normalizeUnitLabel(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/^1\s+/, '')
    .replace(/\s+/g, ' ');
}

function stripUnitMeasurementAnnotation(label: string): string {
  return normalizeUnitLabel(label).replace(MEASUREMENT_ANNOTATION_RE, '').trim();
}

function singularizeUnitLabel(label: string): string {
  if (label.endsWith('ies') && label.length > 4) {
    return `${label.slice(0, -3)}y`;
  }
  if (label.endsWith('es') && label.length > 4 && /(?:ch|sh|x|z|ss)es$/.test(label)) {
    return label.slice(0, -2);
  }
  if (label.endsWith('s') && !label.endsWith('ss') && label.length > 3) {
    return label.slice(0, -1);
  }
  return label;
}

/**
 * Resolves a requested query serving against the units actually supported by `food`.
 * Recognizes explicit pack unit annotations like `"1 bar (36 g)"` or `"1 bottle (295 ml)"`
 * only when every matching unit definition agrees on a single unambiguous conversion
 * (rejects conflicting sizes like `bar = 20 g` alongside `1 bar (45 g)` or duplicate
 * conflicting labels, and never invents package sizes or unsupported conversions).
 */
export function resolveRequestedPortionForFood(
  food: FoodRecord,
  requested: Quantity | null | undefined,
  validUnits?: readonly string[],
): Quantity | null {
  if (!requested || !Number.isFinite(requested.amount) || requested.amount <= 0) return null;
  const allowedUnits = validUnits ?? [
    ...new Set(['g', 'oz', 'ml', 'serving', ...food.units.map((unit) => unit.label)]),
  ];

  const targetNorm = normalizeUnitLabel(requested.unit);
  const targetSingular = singularizeUnitLabel(targetNorm);
  const matchesTarget = (label: string): { matched: boolean; exact: boolean; direct: boolean } => {
    const exact = label === requested.unit;
    const candNorm = normalizeUnitLabel(label);
    const direct = exact || candNorm === targetNorm || singularizeUnitLabel(candNorm) === targetSingular;
    if (direct) return { matched: true, exact, direct: true };
    const stripped = stripUnitMeasurementAnnotation(label);
    const annotated = stripped !== candNorm && (stripped === targetNorm || singularizeUnitLabel(stripped) === targetSingular);
    return { matched: annotated, exact: false, direct: false };
  };

  // Check duplicate conflicting raw definitions inside `food.units` for matching unit labels.
  const matchingRawUnits = food.units.filter((u) => matchesTarget(u.label).matched);
  if (matchingRawUnits.length > 1) {
    const rawFactors: number[] = [];
    for (const rawUnit of matchingRawUnits) {
      try {
        const probeFood: FoodRecord = { ...food, units: [rawUnit] };
        const res = resolveQuantityToBasis(probeFood, { amount: 1, unit: rawUnit.label });
        if (Number.isFinite(res.factor) && res.factor > 0) rawFactors.push(res.factor);
      } catch {
        /* ignore non-convertible duplicate */
      }
    }
    if (rawFactors.length > 1) {
      const baseline = rawFactors[0]!;
      const hasConflict = rawFactors.some((f) => Math.abs(f - baseline) > Math.max(1e-6, baseline * 1e-4));
      if (hasConflict) return null;
    }
  }

  const candidateMatches: { label: string; factor: number; exact: boolean; direct: boolean }[] = [];
  for (const candidate of allowedUnits) {
    const m = matchesTarget(candidate);
    if (!m.matched) continue;
    try {
      const res = resolveQuantityToBasis(food, { amount: requested.amount, unit: candidate });
      if (Number.isFinite(res.factor) && res.factor > 0) {
        candidateMatches.push({ label: candidate, factor: res.factor, exact: m.exact, direct: m.direct });
      }
    } catch {
      /* unit cannot convert to food basis */
    }
  }

  if (candidateMatches.length === 0) return null;
  const baselineFactor = candidateMatches[0]!.factor;
  const hasConflictingSize = candidateMatches.some(
    (entry) => Math.abs(entry.factor - baselineFactor) > Math.max(1e-6, baselineFactor * 1e-4),
  );
  if (hasConflictingSize) return null;

  const chosen =
    candidateMatches.find((entry) => entry.exact)
    ?? candidateMatches.find((entry) => entry.direct)
    ?? candidateMatches[0]!;
  return { amount: requested.amount, unit: chosen.label };
}
