import type { FoodUnit, PrepState, Quantity } from '../domain';
import { calorieMatchTier, compareCalorieFoods, defaultServingKcal, parseCalorieQuery, type EnergyUnit } from './calorieQuery';
import {
  classifyQueryTokens,
  foldLatinDiacritics,
  lightStem,
  normalizeSearchText,
  queryTokens,
  type ExpandedToken,
} from './fuzzyVocab';
import { compareByNutrientIntent, parseNutrientIntentQuery } from './intentQuery';
import { parseQuantityQuery } from './quantityQuery';
import type { SearchCandidate, SearchMatchClass, SearchMatchedVia } from './types';

export { foldLatinDiacritics, normalizeSearchText, queryTokens };

export function matchClassToTier(matchClass: SearchMatchClass): SearchCandidate['matchTier'] {
  if (matchClass <= 1) return 0;
  if (matchClass === 2) return 1;
  if (matchClass <= 5) return 2;
  return 3;
}

/**
 * Word-boundary aware tier check (preserved for backward-compatible callers/tests):
 * - 0: exact normalized string match
 * - 1: word-boundary phrase prefix ("egg" matches "egg salad", NOT "eggplant")
 * - 2: every query token matches a word (or prefix of a word)
 * - 3: partial / unmatched
 */
export function matchTierNormalized(name: string, needle: string, needleTokens: readonly string[]): SearchCandidate['matchTier'] {
  if (!needle) return 3;
  const normalized = normalizeSearchText(name);
  if (normalized === needle) return 0;
  if (normalized.startsWith(`${needle} `)) return 1;
  const words = normalized ? normalized.split(' ') : [];
  if (needleTokens.length === 1 && normalized.startsWith(needle)) {
    return 2;
  }
  if (needleTokens.every((token) => words.some((word) => word === token || word.startsWith(token)))) return 2;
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

export interface ScoredMatch {
  matchClass: SearchMatchClass;
  matchTier: SearchCandidate['matchTier'];
  editDistance: number;
  matchedVia: SearchMatchedVia;
  matchedAlias: string | null;
  matchedRequiredCount: number;
  coverageScore: number;
}

function wordMatchesToken(word: string, exp: ExpandedToken): boolean {
  for (const v of exp.variants) {
    if (word === v.term || (v.prefix && word.startsWith(v.term))) return true;
  }
  return false;
}

function evaluateFieldTokens(
  words: readonly string[],
  expandedTokens: readonly ExpandedToken[],
): {
  matchedCount: number;
  matchedWeight: number;
  exactWordCount: number;
  stemOrSynCount: number;
  prefixCount: number;
  maxEditDist: number;
  totalEditDist: number;
  usedFuzzy: boolean;
  usedSynonym: boolean;
} {
  let matchedCount = 0;
  let matchedWeight = 0;
  let exactWordCount = 0;
  let stemOrSynCount = 0;
  let prefixCount = 0;
  let maxEditDist = 0;
  let totalEditDist = 0;
  let usedFuzzy = false;
  let usedSynonym = false;

  for (const exp of expandedTokens) {
    let bestRank = 99;
    let bestDist = 99;
    let bestVia: 'exact' | 'stem' | 'synonym' | 'phonetic' | 'fuzzy' = 'fuzzy';

    for (const v of exp.variants) {
      let hit = false;
      let rank = 99;
      if (words.includes(v.term)) {
        hit = true;
        if (v.via === 'exact') rank = 0;
        else if (v.via === 'stem') rank = 1;
        else if (v.via === 'synonym') rank = 3;
        else if (v.editDistance <= 1) rank = 4;
        else rank = 5;
      } else if (v.prefix && words.some((w) => w.startsWith(v.term))) {
        hit = true;
        rank = 2;
      }
      if (hit && (rank < bestRank || (rank === bestRank && v.editDistance < bestDist))) {
        bestRank = rank;
        bestDist = v.editDistance;
        bestVia = v.via;
      }
    }

    if (bestRank < 99) {
      matchedCount++;
      const tokenWeight = exp.weight ?? 1;
      const qualityMultiplier =
        bestRank === 0 ? 1
          : bestRank === 1 ? 0.98
            : bestRank === 3 ? 0.92
              : bestRank === 2 ? 0.9
                : bestRank === 4 ? 0.78
                  : 0.62;
      matchedWeight += tokenWeight * qualityMultiplier;
      if (bestRank === 0) exactWordCount++;
      else if (bestRank === 1 || bestRank === 3) stemOrSynCount++;
      else if (bestRank === 2) prefixCount++;
      if (bestDist > maxEditDist) maxEditDist = bestDist;
      totalEditDist += bestDist;
      if (bestVia === 'fuzzy' || bestVia === 'phonetic') usedFuzzy = true;
      if (bestVia === 'synonym') usedSynonym = true;
    }
  }

  return {
    matchedCount,
    matchedWeight,
    exactWordCount,
    stemOrSynCount,
    prefixCount,
    maxEditDist,
    totalEditDist,
    usedFuzzy,
    usedSynonym,
  };
}

function computeFieldPhraseBonus(
  fieldNorm: string,
  fieldWords: readonly string[],
  requiredTokens: readonly ExpandedToken[],
  correctedNeedle: string,
  totalWeight: number,
): number {
  if (!fieldNorm || !correctedNeedle) return 0;
  if (fieldNorm === correctedNeedle) return 12;
  if (fieldNorm.startsWith(`${correctedNeedle} `)) return 8;
  if (
    requiredTokens.length >= 2 &&
    (fieldNorm.endsWith(` ${correctedNeedle}`) || fieldNorm.includes(` ${correctedNeedle} `))
  ) {
    return 6;
  }
  if (requiredTokens.length < 2 || fieldWords.length < 2) return 0;

  let bigramWeightSum = 0;
  for (let i = 0; i < requiredTokens.length - 1; i++) {
    const left = requiredTokens[i]!;
    const right = requiredTokens[i + 1]!;
    for (let pos = 0; pos < fieldWords.length - 1; pos++) {
      if (wordMatchesToken(fieldWords[pos]!, left) && wordMatchesToken(fieldWords[pos + 1]!, right)) {
        bigramWeightSum += ((left.weight ?? 1) + (right.weight ?? 1)) / 2;
        break;
      }
    }
  }
  const bigramBonus = totalWeight > 0 ? Math.min(5, (bigramWeightSum / totalWeight) * 6) : 0;

  let prevIdx = -1;
  let ordered = true;
  for (const exp of requiredTokens) {
    const idx = fieldWords.findIndex((w, pos) => pos > prevIdx && wordMatchesToken(w, exp));
    if (idx === -1) {
      ordered = false;
      break;
    }
    prevIdx = idx;
  }
  return Math.max(bigramBonus, ordered ? 2 : 0);
}

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

/**
 * Evaluates a food row (name, brand, category, aliases) against a prepared query plan
 * and returns a pack-independent `SearchMatchClass` (0..8), editDistance, matched token count,
 * and pack-independent relevance/coverage score.
 */
export function evaluateFoodMatch(
  input: {
    name: string;
    brand: string | null;
    category: string | null;
    aliases?: readonly string[];
  },
  query: {
    needle: string;
    literalNeedle?: string | undefined;
    requiredTokens: readonly ExpandedToken[];
    softTokens: readonly string[];
    isRelaxedFallback?: boolean;
  },
): ScoredMatch {
  const { needle, literalNeedle, requiredTokens, softTokens, isRelaxedFallback } = query;
  const reqCount = requiredTokens.length;
  const totalWeight = requiredTokens.reduce((sum, exp) => sum + (exp.weight ?? 1), 0);

  const nameNorm = normalizeSearchText(input.name);
  const brandNorm = input.brand ? normalizeSearchText(input.brand) : '';
  const catNorm = input.category ? normalizeSearchText(input.category) : '';
  const nameHasBrandPrefix = Boolean(brandNorm && (nameNorm === brandNorm || nameNorm.startsWith(`${brandNorm} `)));
  const combinedNorm = brandNorm && !nameHasBrandPrefix ? `${brandNorm} ${nameNorm}` : nameNorm;
  const reverseCombinedNorm = brandNorm && !nameHasBrandPrefix ? `${nameNorm} ${brandNorm}` : nameNorm;

  const nameWords = nameNorm ? nameNorm.split(' ') : [];
  const brandWords = brandNorm ? brandNorm.split(' ') : [];
  const combinedWords = combinedNorm ? combinedNorm.split(' ') : [];
  const reverseCombinedWords = reverseCombinedNorm ? reverseCombinedNorm.split(' ') : [];
  const fullWords = brandWords.length > 0 ? [...nameWords, ...brandWords] : nameWords;

  let softBonus = 0;
  if (softTokens.length > 0) {
    for (const s of softTokens) {
      if (fullWords.includes(s)) softBonus += 1.5;
    }
  }

  // Require an ACTUAL stem transformation on a single-token query without soft tokens ("rotis" -> "roti"),
  // never firing when soft tokens stripped the query (e.g. "raw rice" must NOT give cooked "Rice" class 1).
  const singleToken = reqCount === 1 ? requiredTokens[0]!.original : '';
  const stemmedSingle = singleToken ? lightStem(singleToken) : '';
  const hasRealStem = reqCount === 1 && softTokens.length === 0 && stemmedSingle !== singleToken && needle === singleToken;

  const fullEval = evaluateFieldTokens(fullWords, requiredTokens);
  const nameEval = evaluateFieldTokens(nameWords, requiredTokens);
  const usedBrand = brandWords.length > 0 && fullEval.matchedCount > nameEval.matchedCount;

  let bestClass: SearchMatchClass = 8;
  let editDistance = 0;
  let matchedVia: SearchMatchedVia = usedBrand ? 'brand' : 'name';
  let matchedAlias: string | null = null;
  let maxMatchedRequired = fullEval.matchedCount;
  let bestMatchedWeight = fullEval.matchedWeight;
  let bestEditDistSum = fullEval.totalEditDist;
  let literalExactBonus = 0;

  const hasDistinctLiteral = Boolean(literalNeedle && literalNeedle !== needle);
  if (
    hasDistinctLiteral &&
    (nameNorm === literalNeedle || combinedNorm === literalNeedle || reverseCombinedNorm === literalNeedle)
  ) {
    bestClass = 0;
    matchedVia = nameNorm === literalNeedle ? 'name' : 'brand';
    maxMatchedRequired = reqCount;
    bestMatchedWeight = totalWeight;
    bestEditDistSum = 0;
    literalExactBonus = 20;
  } else if (needle && (nameNorm === needle || combinedNorm === needle || reverseCombinedNorm === needle)) {
    bestClass = 0;
    matchedVia = nameNorm === needle ? 'name' : 'brand';
    maxMatchedRequired = reqCount;
  } else if (hasRealStem && nameNorm === stemmedSingle) {
    bestClass = 1;
    matchedVia = 'name';
    maxMatchedRequired = reqCount;
  } else if (
    needle &&
    (nameNorm.startsWith(`${needle} `) || combinedNorm.startsWith(`${needle} `) || reverseCombinedNorm.startsWith(`${needle} `))
  ) {
    bestClass = 2;
    matchedVia = nameNorm.startsWith(`${needle} `) ? 'name' : 'brand';
    maxMatchedRequired = reqCount;
  } else if (reqCount > 0 && fullEval.matchedCount === reqCount) {
    if (!fullEval.usedFuzzy && !fullEval.usedSynonym) {
      if (fullEval.prefixCount === 0) {
        bestClass = 3;
        matchedVia = usedBrand ? 'brand' : 'name';
      } else {
        bestClass = 4;
        matchedVia = usedBrand ? 'brand' : 'name';
      }
    } else if (!fullEval.usedFuzzy && fullEval.usedSynonym) {
      bestClass = 5;
      matchedVia = 'synonym';
    } else if (fullEval.maxEditDist <= 1) {
      bestClass = 6;
      editDistance = Math.max(1, fullEval.maxEditDist);
      matchedVia = 'fuzzy';
    } else {
      bestClass = 7;
      editDistance = fullEval.maxEditDist;
      matchedVia = 'fuzzy';
    }
  }

  const correctedNeedle = requiredTokens.map((t) => t.correction ?? t.original).join(' ');
  let bestPhraseBonus = Math.max(
    computeFieldPhraseBonus(nameNorm, nameWords, requiredTokens, correctedNeedle, totalWeight),
    brandNorm ? computeFieldPhraseBonus(combinedNorm, combinedWords, requiredTokens, correctedNeedle, totalWeight) : 0,
    brandNorm ? computeFieldPhraseBonus(reverseCombinedNorm, reverseCombinedWords, requiredTokens, correctedNeedle, totalWeight) : 0,
  );

  // Check aliases (exact alias -> class 1; non-exact alias/fuzzy -> class 5..7; partial aliases also contribute
  // distinctive term weight and phrase bonus without relying on any brand list).
  if (input.aliases && input.aliases.length > 0) {
    for (const alias of input.aliases) {
      const aliasNorm = normalizeSearchText(alias);
      if (!aliasNorm) continue;
      const aliasWords = aliasNorm.split(' ');
      const aliasPhrase = computeFieldPhraseBonus(aliasNorm, aliasWords, requiredTokens, correctedNeedle, totalWeight);
      if (aliasPhrase > 0) {
        bestPhraseBonus = Math.max(bestPhraseBonus, Math.max(0, aliasPhrase - 0.5));
      }

      if ((hasDistinctLiteral && aliasNorm === literalNeedle) || (needle && aliasNorm === needle)) {
        const isLiteralAlias = Boolean(hasDistinctLiteral && aliasNorm === literalNeedle);
        maxMatchedRequired = reqCount;
        bestMatchedWeight = Math.max(bestMatchedWeight, totalWeight);
        if (isLiteralAlias) literalExactBonus = Math.max(literalExactBonus, 20);
        if (1 < bestClass) {
          bestClass = 1;
          editDistance = 0;
          matchedVia = 'alias';
          matchedAlias = alias;
          bestEditDistSum = 0;
        } else if (bestClass === 1 && matchedAlias === null && matchedVia !== 'name') {
          matchedAlias = alias;
        }
        if (isLiteralAlias) break;
        if (!hasDistinctLiteral) break;
      }

      const aliasEval = evaluateFieldTokens(aliasWords, requiredTokens);
      if (aliasEval.matchedCount > maxMatchedRequired) maxMatchedRequired = aliasEval.matchedCount;
      const aliasWeighted = aliasEval.matchedWeight * 0.96;
      if (aliasWeighted > bestMatchedWeight) {
        bestMatchedWeight = aliasWeighted;
        bestEditDistSum = aliasEval.totalEditDist;
        if (bestClass === 8 && aliasEval.matchedCount > 0) {
          matchedVia = aliasEval.usedFuzzy ? 'fuzzy' : 'alias';
          matchedAlias = alias;
        }
      }
      if (bestClass > 5 && reqCount > 0 && aliasEval.matchedCount === reqCount) {
        const aliasClass: SearchMatchClass = !aliasEval.usedFuzzy
          ? 5
          : aliasEval.maxEditDist <= 1
            ? 6
            : 7;
        if (aliasClass < bestClass) {
          bestClass = aliasClass;
          editDistance = aliasEval.usedFuzzy ? Math.max(1, aliasEval.maxEditDist) : 0;
          matchedVia = aliasEval.usedFuzzy ? 'fuzzy' : 'alias';
          matchedAlias = alias;
          bestEditDistSum = aliasEval.totalEditDist;
        }
      }
    }
  }

  // Check category match if still weak (e.g. "indian dessert", "beverage", "salad").
  if (bestClass > 5 && catNorm && reqCount > 0) {
    const combinedWithCat = [...fullWords, ...catNorm.split(' ')];
    const catEval = evaluateFieldTokens(combinedWithCat, requiredTokens);
    if (catEval.matchedCount > maxMatchedRequired) maxMatchedRequired = catEval.matchedCount;
    if (catEval.matchedCount === reqCount && !catEval.usedFuzzy) {
      bestClass = 5;
      editDistance = 0;
      matchedVia = 'category';
      bestMatchedWeight = Math.max(bestMatchedWeight, catEval.matchedWeight * 0.9);
      bestEditDistSum = catEval.totalEditDist;
    }
  }

  if (isRelaxedFallback && bestClass < 8 && maxMatchedRequired < reqCount) {
    bestClass = 8;
  }

  const effectiveWordCount = usedBrand
    ? combinedWords.length
    : matchedVia === 'alias' && matchedAlias
      ? Math.min(nameWords.length, Math.max(1, normalizeSearchText(matchedAlias).split(' ').filter(Boolean).length))
      : nameWords.length;
  const extraWords = Math.max(0, effectiveWordCount - Math.max(1, reqCount));
  const conciseness = Math.max(0, 8 - extraWords * 1.5) + softBonus;

  const aliasPenalty = matchedVia === 'alias' && matchedAlias && matchedAlias.length > 40 ? -4 : 0;
  const weightedCoverageRatio = totalWeight > 0 ? bestMatchedWeight / totalWeight : 0;
  const coverageScore = round4(
    conciseness + weightedCoverageRatio * 36 + bestPhraseBonus + literalExactBonus + aliasPenalty - bestEditDistSum * 3,
  );

  return {
    matchClass: bestClass,
    matchTier: matchClassToTier(bestClass),
    editDistance,
    matchedVia,
    matchedAlias,
    matchedRequiredCount: maxMatchedRequired,
    coverageScore,
  };
}

function effectiveMatchClass(candidate: SearchCandidate): SearchMatchClass {
  if (candidate.matchClass !== undefined) return candidate.matchClass;
  if (candidate.matchTier === 0) return candidate.matchedAlias ? 1 : 0;
  if (candidate.matchTier === 1) return 2;
  if (candidate.matchTier === 2) return 3;
  return 8;
}

export function rankCandidates(
  candidates: readonly SearchCandidate[],
  query: string,
  preferredPrepState?: PrepState,
  options?: {
    energyUnit?: EnergyUnit;
    allowCalorieMatch?: boolean;
    allowIntentMatch?: boolean;
    requestedQuantity?: Quantity | null;
    globalUnits?: readonly FoodUnit[] | undefined;
  },
): SearchCandidate[] {
  const calorieQuery = options?.allowCalorieMatch === false ? null : parseCalorieQuery(query, options?.energyUnit);
  if (calorieQuery) {
    return candidates
      .map((candidate) => ({
        ...candidate,
        matchTier: calorieMatchTier(defaultServingKcal(candidate.food), calorieQuery),
        prepStateMatch: false,
      }))
      .sort(
        (a, b) =>
          Number(a.bucket === 'database') - Number(b.bucket === 'database') ||
          compareCalorieFoods(a.food, b.food, calorieQuery) ||
          a.packPriority - b.packPriority ||
          (a.food.source_pack_id ?? '').localeCompare(b.food.source_pack_id ?? '') ||
          a.withinPackRank - b.withinPackRank ||
          a.food.id.localeCompare(b.food.id),
      );
  }

  const intentQuery = options?.allowIntentMatch === false ? null : parseNutrientIntentQuery(query, options?.energyUnit);
  if (intentQuery && !intentQuery.residualQuery) {
    return [...candidates].sort(
      (a, b) =>
        Number(a.bucket === 'database') - Number(b.bucket === 'database') ||
        compareByNutrientIntent(a.food, b.food, intentQuery.sortBy) ||
        a.packPriority - b.packPriority ||
        (a.food.source_pack_id ?? '').localeCompare(b.food.source_pack_id ?? '') ||
        a.withinPackRank - b.withinPackRank ||
        a.food.id.localeCompare(b.food.id),
    );
  }

  const baseQuery = intentQuery?.residualQuery || query;
  const quantityQuery = options?.allowIntentMatch === false ? null : parseQuantityQuery(baseQuery);
  const effectiveQuery = quantityQuery?.residualQuery || baseQuery;
  const effectiveRequestedQuantity = options?.requestedQuantity ?? quantityQuery?.quantity ?? null;
  const prep = preferredPreparation(effectiveQuery, preferredPrepState);
  const { required, soft } = classifyQueryTokens(effectiveQuery);
  const needle = normalizeSearchText(effectiveQuery);
  const literalNeedle = normalizeSearchText(baseQuery);
  const fallbackExpanded: ExpandedToken[] = required.map((token, idx) => ({
    original: token,
    variants: [{ term: token, editDistance: 0, via: 'exact', prefix: idx === required.length - 1 && token.length >= 1 }],
    correction: null,
  }));

  return candidates
    .map((candidate) => {
      if (candidate.matchClass !== undefined) {
        return {
          ...candidate,
          prepStateMatch: prep !== undefined ? candidate.food.prep_state === prep : candidate.prepStateMatch,
        };
      }
      const scored = evaluateFoodMatch(
        {
          name: candidate.food.name,
          brand: candidate.food.brand,
          category: candidate.food.category,
          ...(candidate.matchedAlias ? { aliases: [candidate.matchedAlias] } : {}),
        },
        { needle, literalNeedle, requiredTokens: fallbackExpanded, softTokens: soft },
      );
      return {
        ...candidate,
        matchClass: scored.matchClass,
        matchTier: scored.matchTier,
        editDistance: scored.editDistance,
        matchedVia: scored.matchedVia,
        relevanceScore: scored.coverageScore,
        prepStateMatch: prep !== undefined && candidate.food.prep_state === prep,
      };
    })
    .sort((a, b) => {
      // Strictly total, mathematically transitive lexicographic ordering:
      // 1. Yours before Database
      const bucketDiff = Number(a.bucket === 'database') - Number(b.bucket === 'database');
      if (bucketDiff !== 0) return bucketDiff;
      // 2. Non-demoted before same-name demoted duplicates
      const dupDiff = Number(Boolean(a.isDuplicateName)) - Number(Boolean(b.isDuplicateName));
      if (dupDiff !== 0) return dupDiff;
      // 3. Pack-independent matchClass (never cross-pack BM25)
      const classDiff = effectiveMatchClass(a) - effectiveMatchClass(b);
      if (classDiff !== 0) return classDiff;
      // 4. Preferred prep state
      const prepDiff = Number(b.prepStateMatch) - Number(a.prepStateMatch);
      if (prepDiff !== 0) return prepDiff;
      // 5. Nutrient intent sort (when combined with text, e.g. "high protein chowder")
      if (intentQuery) {
        const foodA = options?.globalUnits?.length
          ? { ...a.food, units: appendFallbackFoodUnits(a.food.units, options.globalUnits) }
          : a.food;
        const foodB = options?.globalUnits?.length
          ? { ...b.food, units: appendFallbackFoodUnits(b.food.units, options.globalUnits) }
          : b.food;
        const intentDiff = compareByNutrientIntent(foodA, foodB, intentQuery.sortBy, effectiveRequestedQuantity);
        if (intentDiff !== 0) return intentDiff;
      }
      // 6. Pack-independent relevanceScore (distinctive term weights, phrase match, conciseness)
      const relA = a.relevanceScore ?? 0;
      const relB = b.relevanceScore ?? 0;
      if (relA !== relB) return relB - relA;
      // 7. Pack priority
      const prioDiff = a.packPriority - b.packPriority;
      if (prioDiff !== 0) return prioDiff;
      // 8. Pack ID grouping (guarantees transitivity before comparing pack-local scores)
      const packDiff = (a.food.source_pack_id ?? '').localeCompare(b.food.source_pack_id ?? '');
      if (packDiff !== 0) return packDiff;
      // 9. Pack-local score (only compares rows within the exact same pack)
      const scoreA = a.withinPackScore ?? 0;
      const scoreB = b.withinPackScore ?? 0;
      if (scoreA !== scoreB) return scoreB - scoreA;
      // 10. Deterministic tie-breakers
      return a.withinPackRank - b.withinPackRank || a.food.id.localeCompare(b.food.id);
    });
}

/**
 * Demotes same-name duplicates (same normalized name + brand) that appear after
 * the highest-ranked representative, without hiding distinct-nutrition variants.
 * Also marks the primary representative with `hasSameNamePeer: true` when another
 * zero-edit peer shares its matchTier so AI `strongMatch` never auto-picks ambiguously.
 */
export function demoteDuplicateNames(candidates: readonly SearchCandidate[]): SearchCandidate[] {
  const firstByKey = new Map<string, number>();
  const primary: SearchCandidate[] = [];
  const demoted: SearchCandidate[] = [];

  for (const candidate of candidates) {
    const nameKey = normalizeSearchText(candidate.food.name);
    const brandKey = candidate.food.brand ? normalizeSearchText(candidate.food.brand) : '';
    const key = `${nameKey}\0${brandKey}`;
    const existingIdx = nameKey ? firstByKey.get(key) : undefined;
    if (existingIdx !== undefined) {
      const first = primary[existingIdx]!;
      if (
        (first.editDistance ?? 0) === 0 &&
        (candidate.editDistance ?? 0) === 0 &&
        first.matchTier === candidate.matchTier &&
        !first.hasSameNamePeer
      ) {
        primary[existingIdx] = { ...first, hasSameNamePeer: true };
      }
      demoted.push({ ...candidate, isDuplicateName: true });
    } else {
      if (nameKey) firstByKey.set(key, primary.length);
      primary.push(candidate.isDuplicateName ? { ...candidate, isDuplicateName: false } : candidate);
    }
  }
  return demoted.length > 0 ? [...primary, ...demoted] : primary;
}

export function mergeFoodUnits(base: readonly FoodUnit[], personal: readonly FoodUnit[]): FoodUnit[] {
  return [...new Map([...base, ...personal].map((unit) => [unit.label, unit])).values()];
}

/** Appends global fallback units only for labels not already defined by the food or its personal units. */
export function appendFallbackFoodUnits(baseUnits: readonly FoodUnit[], fallbackUnits: readonly FoodUnit[]): FoodUnit[] {
  if (fallbackUnits.length === 0) return [...baseUnits];
  const present = new Set(baseUnits.map((unit) => unit.label));
  const extras = fallbackUnits.filter((unit) => !present.has(unit.label));
  return extras.length > 0 ? [...baseUnits, ...extras] : [...baseUnits];
}
