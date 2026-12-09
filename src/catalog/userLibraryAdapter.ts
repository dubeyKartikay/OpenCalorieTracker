import { calculateNutrition, calculateRecipeTotal, foodRecordSchema, resolveQuantityToBasis, scaleNutrients, sumNutrients } from '../domain';
import type { FoodRecord, FoodUnit, MealTemplate, NormalizedBarcode, NutrientAggregate, PackMeta, Quantity } from '../domain';
import type { SqlDatabase } from '../storage/driver';
import { LibraryRepo } from '../storage/repos/libraryRepo';
import { foodKey } from '../storage/repos/shared';
import { calorieMatchTier, compareCalorieFoods, defaultServingKcal, parseCalorieQuery } from './calorieQuery';
import { matchTier, mergeFoodUnits, normalizeSearchText, preferredPreparation, queryTokens } from './ranker';
import type { FoodSourceAdapter, SearchCandidate, SearchOptions } from './types';

export class UserLibraryAdapter implements FoodSourceAdapter {
  readonly sourceId = 'user';
  readonly bucket = 'yours' as const;
  private readonly library: LibraryRepo;
  constructor(private readonly db: SqlDatabase) { this.library = new LibraryRepo(db); }
  async getMeta(): Promise<PackMeta> {
    return { pack_id: 'user', name: 'Yours', version: '1', kind: 'custom', region: null, license: 'Private', attribution_text: 'Your library', attribution_url: null, schema_version: 1 };
  }
  private mergePersonalUnits(food: FoodRecord, personal: FoodUnit[]): FoodRecord {
    // Keep auto-derived meal `portion` authoritative over any stale personal row with the same label.
    const hasDerivedPortion = !food.source_pack_id && food.id.startsWith('meal:') && food.units.some((unit) => unit.label === 'portion');
    const filteredPersonal = hasDerivedPortion ? personal.filter((unit) => unit.label !== 'portion') : personal;
    return filteredPersonal.length > 0 ? { ...food, units: mergeFoodUnits(food.units, filteredPersonal) } : food;
  }
  private async personalUnits(food: FoodRecord): Promise<FoodRecord> {
    return this.mergePersonalUnits(food, await this.library.listUserFoodUnits(foodKey(food)));
  }
  private loggable(meal: MealTemplate, total = calculateRecipeTotal(meal.ingredients)): FoodRecord {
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
      const foods = [...custom, ...meals.map(meal => this.loggable(meal))];
      const matching = foods
        .filter((food) => {
          const kcal = defaultServingKcal(food);
          return kcal >= calorieQuery.minKcal && kcal <= calorieQuery.maxKcal;
        })
        .sort((a, b) =>
          compareCalorieFoods(a, b, calorieQuery) ||
          normalizeSearchText(a.name).localeCompare(normalizeSearchText(b.name)) ||
          a.id.localeCompare(b.id),
        )
        .slice(0, limit);
      const unitsByKey = await this.library.listUserFoodUnitsForKeys(matching.map((food) => foodKey(food)));
      return matching.map((food, index) => ({
        food: this.mergePersonalUnits(food, unitsByKey.get(foodKey(food)) ?? []),
        bucket: this.bucket,
        sourceLabel: 'Yours',
        packPriority: 0,
        matchTier: calorieMatchTier(defaultServingKcal(food), calorieQuery),
        prepStateMatch: false,
        withinPackRank: index,
        matchedAlias: null,
      }));
    }
    const tokens = queryTokens(query);
    if (tokens.length === 0) return [];
    const [custom, meals] = await Promise.all([
      includeFoods ? this.library.listCustomFoods() : Promise.resolve([]),
      includeMeals ? this.library.listMealTemplates() : Promise.resolve([]),
    ]);
    const matchingMeals = options.exactMeals ? meals.filter(meal => matchTier(meal.name, query) === 0) : meals;
    const foods = [...custom, ...matchingMeals.map(meal => this.loggable(meal))];
    const prep = preferredPreparation(query, options.preferredPrepState);
    const matching = foods
      .filter((food) => tokens.some((token) => queryTokens(`${food.name} ${food.brand ?? ''}`).some((word) => word.startsWith(token))))
      .sort((a, b) =>
        matchTier(a.name, query) - matchTier(b.name, query) ||
        Number(prep !== undefined && b.prep_state === prep) - Number(prep !== undefined && a.prep_state === prep) ||
        normalizeSearchText(a.name).localeCompare(normalizeSearchText(b.name)) ||
        a.id.localeCompare(b.id),
      )
      .slice(0, limit);
    const unitsByKey = await this.library.listUserFoodUnitsForKeys(matching.map((food) => foodKey(food)));
    return matching.map((food, index) => ({
      food: this.mergePersonalUnits(food, unitsByKey.get(foodKey(food)) ?? []),
      bucket: this.bucket,
      sourceLabel: 'Yours',
      packPriority: 0,
      matchTier: matchTier(food.name, query),
      prepStateMatch: prep !== undefined && food.prep_state === prep,
      withinPackRank: index,
      matchedAlias: null,
    }));
  }
  async lookupBarcode(code: NormalizedBarcode): Promise<FoodRecord | null> {
    const food = await this.library.findCustomFoodByBarcode(code);
    return food ? this.personalUnits(food) : null;
  }
  /**
   * Resolves a fresh food snapshot and nutrient aggregate from a single transaction.
   * `fallbackUnits` (e.g. global units) are appended only for labels not already defined on the food,
   * preserving food-specific unit and density precedence.
   */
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
  /** Copy unknownCount into the diary's unknown_nutrient_counts for composite items. */
  async getNutritionForQuantity(id: string, quantity: Quantity, fallbackUnits: FoodUnit[] = []): Promise<NutrientAggregate | null> {
    const resolved = await this.resolveForQuantity(id, quantity, fallbackUnits);
    return resolved?.aggregate ?? null;
  }
}
