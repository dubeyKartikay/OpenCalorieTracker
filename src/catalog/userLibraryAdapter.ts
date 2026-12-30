import { calculateNutrition, calculateRecipeTotal, foodRecordSchema, resolveQuantityToBasis, scaleNutrients, sumNutrients } from '../domain';
import type { FoodRecord, FoodUnit, MealTemplate, NormalizedBarcode, NutrientAggregate, PackMeta, Quantity } from '../domain';
import type { SqlDatabase } from '../storage/driver';
import { LibraryRepo } from '../storage/repos/libraryRepo';
import { foodKey, GLOBAL_FOOD_UNITS_KEY } from '../storage/repos/shared';
import { calorieMatchTier, compareCalorieFoods, defaultServingKcal, parseCalorieQuery } from './calorieQuery';
import { classifyQueryTokens, lightStem, matchWordWithTypoGuardrails, normalizeSearchText } from './fuzzyVocab';
import { compareByNutrientIntent, matchesNutrientIntent, parseNutrientIntentQuery } from './intentQuery';
import { parseQuantityQuery } from './quantityQuery';
import { appendFallbackFoodUnits, matchClassToTier, matchTier, mergeFoodUnits, preferredPreparation } from './ranker';
import type { FoodSourceAdapter, SearchCandidate, SearchMatchClass, SearchMatchedVia, SearchOptions } from './types';

// Reuse the same locale rules across all comparisons in a result set.
const searchCollator = new Intl.Collator();

function scoreUserFood(
  food: FoodRecord,
  needle: string,
  literalNeedle: string,
  required: readonly string[],
  soft: readonly string[],
  allowFuzzy: boolean,
): {
  matched: boolean;
  matchClass: SearchMatchClass;
  editDistance: number;
  matchedVia: SearchMatchedVia;
  score: number;
} {
  const nameNorm = normalizeSearchText(food.name);
  const brandNorm = food.brand ? normalizeSearchText(food.brand) : '';
  const nameHasBrandPrefix = Boolean(brandNorm && (nameNorm === brandNorm || nameNorm.startsWith(`${brandNorm} `)));
  const combined = brandNorm && !nameHasBrandPrefix ? `${brandNorm} ${nameNorm}` : nameNorm;
  const reverseCombined = brandNorm && !nameHasBrandPrefix ? `${nameNorm} ${brandNorm}` : nameNorm;
  const nameWords = nameNorm ? nameNorm.split(' ') : [];
  const brandWords = brandNorm ? brandNorm.split(' ') : [];
  const fullWords = brandWords.length > 0 ? [...nameWords, ...brandWords] : nameWords;

  let matchedCount = 0;
  let exactWordCount = 0;
  let maxEdit = 0;
  let usedFuzzy = false;
  let usedSynonym = false;

  for (let i = 0; i < required.length; i++) {
    const token = required[i]!;
    const allowPrefix = i === required.length - 1 || token.length >= 2;
    let bestEdit = 99;
    let bestVia: 'exact' | 'stem' | 'synonym' | 'phonetic' | 'fuzzy' = 'fuzzy';
    let isWholeWord = false;

    for (const word of fullWords) {
      const res = matchWordWithTypoGuardrails(token, word, { allowPrefix, allowFuzzy });
      if (!res.matched) continue;
      const whole = word === token || lightStem(token) === word || lightStem(token) === lightStem(word);
      if (
        res.editDistance < bestEdit ||
        (res.editDistance === bestEdit && whole && !isWholeWord)
      ) {
        bestEdit = res.editDistance;
        bestVia = res.via;
        isWholeWord = whole;
        // No following word can improve an exact whole-word match.
        if (whole && bestEdit === 0) break;
      }
    }

    if (bestEdit < 99) {
      matchedCount++;
      if (isWholeWord && bestEdit === 0 && bestVia !== 'synonym') exactWordCount++;
      if (bestEdit > maxEdit) maxEdit = bestEdit;
      if (bestVia === 'fuzzy' || bestVia === 'phonetic') usedFuzzy = true;
      if (bestVia === 'synonym') usedSynonym = true;
    }
  }

  if (matchedCount === 0) {
    return { matched: false, matchClass: 8, editDistance: 0, matchedVia: 'name', score: 0 };
  }

  const allMatched = matchedCount === required.length;
  if (!allMatched && !(required.length >= 3 && matchedCount >= Math.ceil(required.length * 0.6))) {
    return { matched: false, matchClass: 8, editDistance: 0, matchedVia: 'name', score: 0 };
  }

  let softBonus = 0;
  for (const s of soft) {
    if (fullWords.includes(s)) softBonus += 1.5;
  }

  const singleToken = required.length === 1 ? required[0]! : '';
  const stemmedSingle = singleToken ? lightStem(singleToken) : '';
  const hasRealStem = required.length === 1 && soft.length === 0 && stemmedSingle !== singleToken && needle === singleToken;

  let matchClass: SearchMatchClass = 8;
  let matchedVia: SearchMatchedVia = 'name';
  let editDistance = 0;
  let literalExactBonus = 0;

  const hasDistinctLiteral = Boolean(literalNeedle && literalNeedle !== needle);
  if (hasDistinctLiteral && (nameNorm === literalNeedle || combined === literalNeedle || reverseCombined === literalNeedle)) {
    matchClass = 0;
    matchedVia = nameNorm === literalNeedle ? 'name' : 'brand';
    literalExactBonus = 20;
  } else if (nameNorm === needle || combined === needle || reverseCombined === needle) {
    matchClass = 0;
    matchedVia = nameNorm === needle ? 'name' : 'brand';
  } else if (hasRealStem && nameNorm === stemmedSingle) {
    matchClass = 1;
  } else if (nameNorm.startsWith(`${needle} `) || combined.startsWith(`${needle} `) || reverseCombined.startsWith(`${needle} `)) {
    matchClass = 2;
    matchedVia = nameNorm.startsWith(`${needle} `) ? 'name' : 'brand';
  } else if (allMatched) {
    if (!usedFuzzy && !usedSynonym) {
      matchClass = exactWordCount === required.length ? 3 : 4;
    } else if (!usedFuzzy && usedSynonym) {
      matchClass = 5;
      matchedVia = 'synonym';
    } else if (maxEdit <= 1) {
      matchClass = 6;
      editDistance = Math.max(1, maxEdit);
      matchedVia = 'fuzzy';
    } else {
      matchClass = 7;
      editDistance = maxEdit;
      matchedVia = 'fuzzy';
    }
  }

  const extraWords = Math.max(0, nameWords.length - Math.max(1, required.length));
  const conciseness = Math.max(0, 12 - extraWords * 2.0) + softBonus;
  const score = conciseness + (matchedCount / Math.max(1, required.length)) * 10 + literalExactBonus - editDistance * 3;
  return { matched: true, matchClass, editDistance, matchedVia, score };
}

export class UserLibraryAdapter implements FoodSourceAdapter {
  readonly sourceId = 'user';
  readonly bucket = 'yours' as const;
  private readonly library: LibraryRepo;
  constructor(private readonly db: SqlDatabase) {
    this.library = new LibraryRepo(db);
  }
  async getMeta(): Promise<PackMeta> {
    return { pack_id: 'user', name: 'Yours', version: '1', kind: 'custom', region: null, license: 'Private', attribution_text: 'Your library', attribution_url: null, schema_version: 2 };
  }
  mergePersonalUnits(food: FoodRecord, personal: FoodUnit[]): FoodRecord {
    const hasDerivedPortion = !food.source_pack_id && food.id.startsWith('meal:') && food.units.some((unit) => unit.label === 'portion');
    const filteredPersonal = hasDerivedPortion ? personal.filter((unit) => unit.label !== 'portion') : personal;
    return filteredPersonal.length > 0 ? { ...food, units: mergeFoodUnits(food.units, filteredPersonal) } : food;
  }
  private async personalUnits(food: FoodRecord): Promise<FoodRecord> {
    return this.mergePersonalUnits(food, await this.library.listUserFoodUnits(foodKey(food)));
  }
  loggable(meal: MealTemplate, total = calculateRecipeTotal(meal.ingredients)): FoodRecord {
    const id = 'meal:' + meal.id;
    const servings = meal.servings_count ?? 1;
    const servingGrams = meal.cooked_weight_g === null ? null : meal.cooked_weight_g / servings;
    const derivedUnits: FoodUnit[] = servingGrams !== null && servings > 1
      ? [{ label: 'portion', grams: servingGrams, ml: null }]
      : [];
    return foodRecordSchema.parse({
      id, name: meal.name, category: 'Saved meal', prep_state: 'prepared',
      basis: 'per_serving', serving_g: servingGrams,
      nutrients: total.nutrients === null ? null : scaleNutrients(total.nutrients, 1 / servings),
      units: derivedUnits, provenance_kind: 'user', source_id: id, source_version: String(meal.version),
    });
  }
  async getById(id: string): Promise<FoodRecord | null> {
    const meal = id.startsWith('meal:') ? await this.library.getMealTemplate(id.slice(5)) : null;
    const food = meal ? this.loggable(meal) : await this.library.getCustomFood(id);
    return food ? this.personalUnits(food) : null;
  }
  async search(query: string, options: SearchOptions = {}): Promise<SearchCandidate[]> {
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1) throw new Error('Search limit must be a positive integer');
    const kind = options.kind ?? 'all';
    const includeFoods = kind !== 'meal';
    const includeMeals = kind !== 'food';

    const calorieQuery = options.exactMeals ? null : parseCalorieQuery(query, options.energyUnit);
    if (calorieQuery) {
      const [custom, meals] = await Promise.all([
        includeFoods ? this.library.listCustomFoods() : Promise.resolve([]),
        includeMeals ? this.library.listMealTemplates() : Promise.resolve([]),
      ]);
      const foods = [...custom, ...meals.map((meal) => this.loggable(meal))];
      const matching = foods
        .filter((food) => {
          const kcal = defaultServingKcal(food);
          return kcal >= calorieQuery.minKcal && kcal <= calorieQuery.maxKcal;
        })
        .sort((a, b) =>
          compareCalorieFoods(a, b, calorieQuery) ||
          searchCollator.compare(normalizeSearchText(a.name), normalizeSearchText(b.name)) ||
          searchCollator.compare(a.id, b.id),
        )
        .slice(0, limit);
      const unitsByKey = await this.library.listUserFoodUnitsForKeys(matching.map((food) => foodKey(food)));
      return matching.map((food, index) => {
        const tier = calorieMatchTier(defaultServingKcal(food), calorieQuery);
        return {
          food: this.mergePersonalUnits(food, unitsByKey.get(foodKey(food)) ?? []),
          bucket: this.bucket,
          sourceLabel: 'Yours',
          packPriority: 0,
          matchTier: tier,
          matchClass: tier === 0 ? 0 : tier === 1 ? 2 : tier === 2 ? 4 : 8,
          editDistance: 0,
          matchedVia: 'calorie',
          withinPackScore: 100 - index,
          prepStateMatch: false,
          withinPackRank: index,
          matchedAlias: null,
        };
      });
    }

    const intent = options.exactMeals ? null : parseNutrientIntentQuery(query, options.energyUnit);
    if (intent && !intent.residualQuery) {
      const [custom, meals] = await Promise.all([
        includeFoods ? this.library.listCustomFoods() : Promise.resolve([]),
        includeMeals ? this.library.listMealTemplates() : Promise.resolve([]),
      ]);
      const foods = [...custom, ...meals.map((meal) => this.loggable(meal))]
        .filter((food) => matchesNutrientIntent(food, intent))
        .sort((a, b) => compareByNutrientIntent(a, b, intent.sortBy) || searchCollator.compare(normalizeSearchText(a.name), normalizeSearchText(b.name)))
        .slice(0, limit);
      const unitsByKey = await this.library.listUserFoodUnitsForKeys(foods.map((food) => foodKey(food)));
      return foods.map((food, index) => ({
        food: this.mergePersonalUnits(food, unitsByKey.get(foodKey(food)) ?? []),
        bucket: this.bucket,
        sourceLabel: 'Yours',
        packPriority: 0,
        matchTier: 0,
        matchClass: 0,
        editDistance: 0,
        matchedVia: 'intent',
        withinPackScore: 100 - index,
        prepStateMatch: false,
        withinPackRank: index,
        matchedAlias: null,
      }));
    }

    const baseQuery = intent?.residualQuery || query;
    const quantityQuery = options.exactMeals ? null : parseQuantityQuery(baseQuery);
    const effectiveQuery = quantityQuery?.residualQuery || baseQuery;
    const classified = classifyQueryTokens(effectiveQuery);
    if (classified.required.length === 0) return [];
    const needle = normalizeSearchText(effectiveQuery);
    const literalNeedle = normalizeSearchText(baseQuery);
    const allowFuzzy = !options.disableTypoCorrection && !options.exactMeals;
    const requestedQuantity = quantityQuery?.quantity ?? null;

    const [custom, meals, globalUnits] = await Promise.all([
      includeFoods ? this.library.listCustomFoods() : Promise.resolve([]),
      includeMeals ? this.library.listMealTemplates() : Promise.resolve([]),
      intent && requestedQuantity
        ? this.library.listUserFoodUnits(GLOBAL_FOOD_UNITS_KEY)
        : Promise.resolve([] as FoodUnit[]),
    ]);
    const matchingMeals = options.exactMeals ? meals.filter((meal) => matchTier(meal.name, effectiveQuery) === 0) : meals;
    const rawFoods = [...custom, ...matchingMeals.map((meal) => this.loggable(meal))];
    const unitsByKey = intent && requestedQuantity
      ? await this.library.listUserFoodUnitsForKeys(rawFoods.map((food) => foodKey(food)))
      : new Map<string, FoodUnit[]>();
    const foods = intent && requestedQuantity
      ? rawFoods.map((food) => this.mergePersonalUnits(food, unitsByKey.get(foodKey(food)) ?? []))
      : rawFoods;
    const prep = preferredPreparation(effectiveQuery, options.preferredPrepState);

    const scored: {
      food: FoodRecord;
      evalFood: FoodRecord;
      normalizedName: string;
      matchClass: SearchMatchClass;
      editDistance: number;
      matchedVia: SearchMatchedVia;
      score: number;
      prepStateMatch: boolean;
    }[] = [];

    for (const food of foods) {
      const evalFood = globalUnits.length > 0
        ? { ...food, units: appendFallbackFoodUnits(food.units, globalUnits) }
        : food;
      if (intent && !matchesNutrientIntent(evalFood, intent, requestedQuantity)) continue;
      const res = scoreUserFood(food, needle, literalNeedle, classified.required, classified.soft, allowFuzzy);
      if (!res.matched) continue;
      scored.push({
        food,
        evalFood,
        normalizedName: normalizeSearchText(food.name),
        matchClass: res.matchClass,
        editDistance: res.editDistance,
        matchedVia: res.matchedVia,
        score: res.score,
        prepStateMatch: prep !== undefined && food.prep_state === prep,
      });
    }

    scored.sort(
      (a, b) =>
        a.matchClass - b.matchClass ||
        Number(b.prepStateMatch) - Number(a.prepStateMatch) ||
        (intent ? compareByNutrientIntent(a.evalFood, b.evalFood, intent.sortBy, requestedQuantity) : 0) ||
        b.score - a.score ||
        searchCollator.compare(a.normalizedName, b.normalizedName) ||
        searchCollator.compare(a.food.id, b.food.id),
    );

    const top = scored.slice(0, limit);
    const hydratedUnitsByKey = intent && requestedQuantity
      ? unitsByKey
      : await this.library.listUserFoodUnitsForKeys(top.map((item) => foodKey(item.food)));
    return top.map((item, index) => ({
      food: intent && requestedQuantity
        ? item.food
        : this.mergePersonalUnits(item.food, hydratedUnitsByKey.get(foodKey(item.food)) ?? []),
      bucket: this.bucket,
      sourceLabel: 'Yours',
      packPriority: 0,
      matchTier: matchClassToTier(item.matchClass),
      matchClass: item.matchClass,
      editDistance: item.editDistance,
      matchedVia: item.matchedVia,
      relevanceScore: Math.round(item.score * 10_000) / 10_000,
      withinPackScore: item.score,
      prepStateMatch: item.prepStateMatch,
      withinPackRank: index,
      matchedAlias: null,
    }));
  }
  async lookupBarcode(code: NormalizedBarcode): Promise<FoodRecord | null> {
    const food = await this.library.findCustomFoodByBarcode(code);
    return food ? this.personalUnits(food) : null;
  }
  async resolveForQuantity(
    id: string,
    quantity: Quantity,
    fallbackUnits: FoodUnit[] = [],
  ): Promise<{ food: FoodRecord; aggregate: NutrientAggregate } | null> {
    return this.db.withTransactionAsync(async (tx) => {
      const adapter = new UserLibraryAdapter(tx);
      const meal = id.startsWith('meal:') ? await adapter.library.getMealTemplate(id.slice(5)) : null;
      const total = meal ? calculateRecipeTotal(meal.ingredients) : null;
      const baseFood = meal && total ? adapter.loggable(meal, total) : await adapter.library.getCustomFood(id);
      if (!baseFood) return null;
      const withPersonal = await adapter.personalUnits(baseFood);
      const extras = fallbackUnits.filter((unit) => !withPersonal.units.some((item) => item.label === unit.label));
      const food = extras.length > 0 ? { ...withPersonal, units: [...withPersonal.units, ...extras] } : withPersonal;
      if (!meal || !total) {
        return { food, aggregate: sumNutrients([calculateNutrition(food, quantity)]) };
      }
      const factor = resolveQuantityToBasis(food, quantity).factor;
      return {
        food,
        aggregate: { ...total, nutrients: food.nutrients === null ? null : scaleNutrients(food.nutrients, factor) },
      };
    });
  }
  async getNutritionForQuantity(id: string, quantity: Quantity, fallbackUnits: FoodUnit[] = []): Promise<NutrientAggregate | null> {
    const resolved = await this.resolveForQuantity(id, quantity, fallbackUnits);
    return resolved?.aggregate ?? null;
  }
}
