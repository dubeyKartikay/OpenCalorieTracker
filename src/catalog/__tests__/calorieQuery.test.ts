import { describe, expect, it } from 'vitest';
import { generateId, KJ_PER_KCAL } from '../../domain';
import { buildFixturePack, food, meta, resources } from '../../storage/__tests__/fixtures';
import { LibraryRepo } from '../../storage/repos/libraryRepo';
import {
  calorieMatchTier,
  defaultServingKcal,
  parseCalorieQuery,
} from '../calorieQuery';
import { rankCandidates } from '../ranker';
import { FoodSourceRegistry } from '../registry';
import type { SearchCandidate } from '../types';

const scope = resources();

const candidate = (overrides: Partial<SearchCandidate> = {}): SearchCandidate => ({
  food: food(),
  bucket: 'database',
  sourceLabel: 'USDA',
  packPriority: 100,
  matchTier: 0,
  prepStateMatch: false,
  withinPackRank: 0,
  matchedAlias: null,
  ...overrides,
});

describe('parseCalorieQuery and calorie helpers', () => {
  it('parses bare numbers, unit suffixes, approximate prefix, commas, and ranges', () => {
    expect(parseCalorieQuery('300')).toMatchObject({
      targetKcal: 300,
      minKcal: 270,
      maxKcal: 330,
      isRange: false,
      unit: 'kcal',
    });
    expect(parseCalorieQuery('300 kcal')).toMatchObject({ targetKcal: 300, isRange: false, unit: 'kcal' });
    expect(parseCalorieQuery('300cal')).toMatchObject({ targetKcal: 300, isRange: false, unit: 'kcal' });
    expect(parseCalorieQuery('300 calories')).toMatchObject({ targetKcal: 300, isRange: false, unit: 'kcal' });
    expect(parseCalorieQuery('~1,200')).toMatchObject({ targetKcal: 1200, minKcal: 1080, maxKcal: 1320, isRange: false });
    expect(parseCalorieQuery('0')).toMatchObject({ targetKcal: 0, minKcal: 0, maxKcal: 5, isRange: false });

    const kjExplicit = parseCalorieQuery(`${300 * KJ_PER_KCAL} kJ`, 'kcal')!;
    expect(kjExplicit.targetKcal).toBeCloseTo(300, 6);
    expect(kjExplicit.unit).toBe('kJ');

    const kjDefault = parseCalorieQuery(String(300 * KJ_PER_KCAL), 'kJ')!;
    expect(kjDefault.targetKcal).toBeCloseTo(300, 6);
    expect(kjDefault.unit).toBe('kJ');

    const kcalExplicitInKjMode = parseCalorieQuery('300 kcal', 'kJ')!;
    expect(kcalExplicitInKjMode.targetKcal).toBe(300);
    expect(kcalExplicitInKjMode.unit).toBe('kcal');

    expect(parseCalorieQuery('300-400')).toMatchObject({
      targetKcal: 350,
      minKcal: 300,
      maxKcal: 400,
      isRange: true,
      unit: 'kcal',
    });
    expect(parseCalorieQuery('250 – 350 cal')).toMatchObject({
      minKcal: 250,
      maxKcal: 350,
      isRange: true,
    });
  });

  it('ignores non-calorie text, reversed ranges, negative values, and barcode-sized numbers', () => {
    for (const input of ['', '   ', 'oats', '100% wheat', '2 eggs', '7up', '-300', '400-300', '4006381333931', '999999']) {
      expect(parseCalorieQuery(input)).toBeNull();
    }
  });

  it('computes defaultServingKcal consistently across per_serving, per_100g, and per_100ml', () => {
    expect(defaultServingKcal(food({ basis: 'per_serving', serving_g: 200, nutrients: { ...food().nutrients, kcal: 420 } }))).toBe(420);
    expect(defaultServingKcal(food({ basis: 'per_100g', serving_g: 150, nutrients: { ...food().nutrients, kcal: 200 } }))).toBe(300);
    expect(defaultServingKcal(food({ basis: 'per_100g', serving_g: null, nutrients: { ...food().nutrients, kcal: 200 } }))).toBe(200);
    expect(defaultServingKcal(food({ basis: 'per_100ml', serving_ml: 250, nutrients: { ...food().nutrients, kcal: 60 } }))).toBe(150);
    expect(defaultServingKcal(food({ basis: 'per_100ml', serving_ml: null, nutrients: { ...food().nutrients, kcal: 60 } }))).toBe(60);
  });

  it('assigns calorieMatchTier from exact to out-of-window', () => {
    const query = parseCalorieQuery('300')!;
    expect(calorieMatchTier(300, query)).toBe(0);
    expect(calorieMatchTier(299.7, query)).toBe(0);
    expect(calorieMatchTier(312, query)).toBe(1);
    expect(calorieMatchTier(328, query)).toBe(2);
    expect(calorieMatchTier(500, query)).toBe(3);
  });
});

describe('calorie search across user library and packs', () => {
  it('finds saved meals, custom foods, and database foods by default-serving calories ordered by closeness', async () => {
    const user = await scope.user();
    const library = new LibraryRepo(user);
    const registry = new FoodSourceRegistry(user);

    const p1 = scope.open();
    await buildFixturePack(p1, meta('pack-a'), [
      { food: food({ id: 'a-far', name: 'A far meal', basis: 'per_serving', nutrients: { ...food().nutrients, kcal: 325 } }) },
      { food: food({ id: 'a-100g', name: 'A scaled meal', basis: 'per_100g', serving_g: 150, nutrients: { ...food().nutrients, kcal: 200 } }) }, // 300 kcal
      { food: food({ id: 'a-out', name: 'A out of range', basis: 'per_serving', nutrients: { ...food().nutrients, kcal: 600 } }) },
    ]);
    const p2 = scope.open();
    await buildFixturePack(p2, meta('pack-b'), [
      { food: food({ id: 'b-close', name: 'B close meal', basis: 'per_100ml', serving_ml: 250, nutrients: { ...food().nutrients, kcal: 122 } }) }, // 305 kcal
    ]);
    await registry.mountPack('pack-a', p1, 100);
    await registry.mountPack('pack-b', p2, 10); // Higher pack priority, but 305 kcal is further from 300 than pack-a's 300 kcal!

    const customExact = food({
      id: 'custom-300',
      name: 'Custom snack',
      basis: 'per_serving',
      provenance_kind: 'user',
      source_pack_id: null,
      source_id: null,
      source_version: null,
      nutrients: { ...food().nutrients, kcal: 300 },
    });
    const customClose = food({
      id: 'custom-310',
      name: 'Custom toast',
      basis: 'per_serving',
      provenance_kind: 'user',
      source_pack_id: null,
      source_id: null,
      source_version: null,
      nutrients: { ...food().nutrients, kcal: 310 },
    });
    await library.upsertCustomFood(customExact);
    await library.upsertCustomFood(customClose);

    const mealId = generateId();
    await library.upsertMealTemplate({
      id: mealId,
      name: 'Saved lunch',
      version: 1,
      ingredients: [{ food: food({ nutrients: { ...food().nutrients, kcal: 150 } }), quantity: { amount: 200, unit: 'g' } }], // 300 kcal total
      cooked_weight_g: null,
      servings_count: 1,
      notes: null,
      pinned: false,
      use_count: 0,
      last_used_at: null,
    });

    const result = await registry.search('300');
    // Yours: exact 300 saved meal wins tie over exact 300 custom food, followed by 310 custom food.
    expect(result.yours.map(item => item.food.id)).toEqual([`meal:${mealId}`, 'custom-300', 'custom-310']);
    // Database: exact 300 from pack-a beats closer-priority pack-b's 305, then 325; 600 is excluded.
    expect(result.database.map(item => item.food.id)).toEqual(['a-100g', 'b-close', 'a-far']);
    expect(result.database[0]?.matchTier).toBe(0);

    // Range search returns matching items sorted ascending by calories.
    const ranged = await registry.search('300-325');
    expect(ranged.database.map(item => item.food.id)).toEqual(['a-100g', 'b-close', 'a-far']);

    // exactMeals option (used by AI lookup) stays on text search and does not trigger calorie matching.
    expect((await registry.search('300', { exactMeals: true })).database).toEqual([]);

    await registry.close();
  });

  it('ranks cross-pack calorie candidates by closeness rather than pack priority', () => {
    const farHighPriority = candidate({
      food: food({ id: 'far', basis: 'per_serving', nutrients: { ...food().nutrients, kcal: 320 } }),
      packPriority: 1,
    });
    const exactLowPriority = candidate({
      food: food({ id: 'exact', basis: 'per_serving', nutrients: { ...food().nutrients, kcal: 300 } }),
      packPriority: 500,
    });
    const closeMidPriority = candidate({
      food: food({ id: 'close', basis: 'per_serving', nutrients: { ...food().nutrients, kcal: 295 } }),
      packPriority: 50,
    });
    const ranked = rankCandidates([farHighPriority, exactLowPriority, closeMidPriority], '300');
    expect(ranked.map(item => item.food.id)).toEqual(['exact', 'close', 'far']);
  });
});
