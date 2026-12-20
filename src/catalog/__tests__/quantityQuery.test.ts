import { describe, expect, it } from 'vitest';
import { calculateNutrition } from '../../domain';
import { food } from '../../storage/__tests__/fixtures';
import { parseQuantityQuery, resolveRequestedPortionForFood } from '../quantityQuery';

describe('quantityQuery parsing and food-safe portion resolution', () => {
  it('extracts leading and trailing serving quantities while preserving the food query', () => {
    expect(parseQuantityQuery('30 g Cadbury Dairy Milk')).toEqual({
      quantity: { amount: 30, unit: 'g' },
      rawQuantityText: '30 g',
      residualQuery: 'Cadbury Dairy Milk',
      position: 'leading',
    });
    expect(parseQuantityQuery('30g Cadbury Dairy Milk')).toEqual({
      quantity: { amount: 30, unit: 'g' },
      rawQuantityText: '30 g',
      residualQuery: 'Cadbury Dairy Milk',
      position: 'leading',
    });
    expect(parseQuantityQuery('30 g of Cadbury Dairy Milk')).toEqual({
      quantity: { amount: 30, unit: 'g' },
      rawQuantityText: '30 g',
      residualQuery: 'Cadbury Dairy Milk',
      position: 'leading',
    });
    expect(parseQuantityQuery('Cadbury Dairy Milk 30 g')).toEqual({
      quantity: { amount: 30, unit: 'g' },
      rawQuantityText: '30 g',
      residualQuery: 'Cadbury Dairy Milk',
      position: 'trailing',
    });
    expect(parseQuantityQuery('1.5 oz cheddar cheese')?.quantity).toEqual({ amount: 1.5, unit: 'oz' });
    expect(parseQuantityQuery('250 ml whole milk')?.quantity).toEqual({ amount: 250, unit: 'ml' });
    expect(parseQuantityQuery('0.5 L whole milk')?.quantity).toEqual({ amount: 500, unit: 'ml' });
    expect(parseQuantityQuery('0.5 kg chicken breast')?.quantity).toEqual({ amount: 500, unit: 'g' });
    expect(parseQuantityQuery('2 cups cooked rice')?.quantity).toEqual({ amount: 2, unit: 'cup' });
    expect(parseQuantityQuery('1 bar Cadbury Dairy Milk')).toEqual({
      quantity: { amount: 1, unit: 'bar' },
      rawQuantityText: '1 bar',
      residualQuery: 'Cadbury Dairy Milk',
      position: 'leading',
    });
  });

  it('ignores calorie queries, percentages, comparators, and standalone quantities', () => {
    expect(parseQuantityQuery('')).toBeNull();
    expect(parseQuantityQuery('30 g')).toBeNull();
    expect(parseQuantityQuery('300 kcal')).toBeNull();
    expect(parseQuantityQuery('2% milk')).toBeNull();
    expect(parseQuantityQuery('100% wheat chapati')).toBeNull();
    expect(parseQuantityQuery('7 Up')).toBeNull();
    expect(parseQuantityQuery('chicken under 200 grams')).toBeNull();
    expect(parseQuantityQuery('under 200 grams chicken')).toBeNull();
    expect(parseQuantityQuery('0 g Cadbury Dairy Milk')).toBeNull();
  });

  it('previews requested servings only when supported and never invents package sizes', () => {
    const cadburyPer100g = food({
      id: 'cadbury',
      name: 'Cadbury Dairy Milk',
      basis: 'per_100g',
      serving_g: 45,
      nutrients: { ...food().nutrients, kcal: 534, protein_g: 7.3, carbs_g: 59, fat_g: 30 },
    });
    const resolved30g = resolveRequestedPortionForFood(cadburyPer100g, { amount: 30, unit: 'g' });
    expect(resolved30g).toEqual({ amount: 30, unit: 'g' });
    expect(calculateNutrition(cadburyPer100g, resolved30g!).kcal).toBeCloseTo(160.2, 4);

    // Must NOT invent package/bar size when food has no "bar" or "pack" unit.
    expect(resolveRequestedPortionForFood(cadburyPer100g, { amount: 1, unit: 'bar' })).toBeNull();
    expect(resolveRequestedPortionForFood(cadburyPer100g, { amount: 1, unit: 'pack' })).toBeNull();

    // Supported when the food explicitly defines the unit.
    const cadburyWithBar = food({
      ...cadburyPer100g,
      units: [{ label: 'bar', grams: 45, ml: null }],
    });
    expect(resolveRequestedPortionForFood(cadburyWithBar, { amount: 1, unit: 'bar' })).toEqual({ amount: 1, unit: 'bar' });

    // per_serving with serving_g supports grams; per_serving without serving_g does not invent grams.
    const perServingWithGrams = food({
      id: 'cdm-serving',
      name: 'Cadbury Dairy Milk',
      basis: 'per_serving',
      serving_g: 45,
      nutrients: { ...food().nutrients, kcal: 240 },
    });
    const resolvedFromServing = resolveRequestedPortionForFood(perServingWithGrams, { amount: 30, unit: 'g' });
    expect(resolvedFromServing).toEqual({ amount: 30, unit: 'g' });
    expect(calculateNutrition(perServingWithGrams, resolvedFromServing!).kcal).toBeCloseTo(160, 4);

    const perServingNoGrams = food({
      id: 'mystery-serving',
      name: 'Mystery Chocolate',
      basis: 'per_serving',
      serving_g: null,
      nutrients: { ...food().nutrients, kcal: 240 },
    });
    expect(resolveRequestedPortionForFood(perServingNoGrams, { amount: 30, unit: 'g' })).toBeNull();

    // per_100ml drink without density supports ml, not grams.
    const drink = food({
      id: 'drink',
      name: 'Whole Milk',
      basis: 'per_100ml',
      serving_g: null,
      serving_ml: 250,
      nutrients: { ...food().nutrients, kcal: 61 },
    });
    expect(resolveRequestedPortionForFood(drink, { amount: 30, unit: 'g' })).toBeNull();
    expect(resolveRequestedPortionForFood(drink, { amount: 250, unit: 'ml' })).toEqual({ amount: 250, unit: 'ml' });

    // Recognizes unambiguous measurement-annotated pack units and plural "glasses",
    // while refusing ambiguous multi-size units.
    const annotatedBar = food({
      ...cadburyPer100g,
      units: [{ label: '1 bar (36 g)', grams: 36, ml: null }],
    });
    const resolved2Bars = resolveRequestedPortionForFood(annotatedBar, { amount: 2, unit: 'bar' });
    expect(resolved2Bars).toEqual({ amount: 2, unit: '1 bar (36 g)' });
    expect(calculateNutrition(annotatedBar, resolved2Bars!).kcal).toBeCloseTo(534 * 0.72, 4);

    const ambiguousBars = food({
      ...cadburyPer100g,
      units: [
        { label: '1 bar (36 g)', grams: 36, ml: null },
        { label: '1 bar (50 g)', grams: 50, ml: null },
      ],
    });
    expect(resolveRequestedPortionForFood(ambiguousBars, { amount: 2, unit: 'bar' })).toBeNull();

    const bottleCoke = food({
      id: 'coke',
      name: 'Coke',
      basis: 'per_100ml',
      serving_g: null,
      serving_ml: 295,
      units: [{ label: '1 bottle (295 ml)', grams: null, ml: 295 }],
      nutrients: { ...food().nutrients, kcal: 42 },
    });
    expect(resolveRequestedPortionForFood(bottleCoke, { amount: 2, unit: 'bottle' })).toEqual({
      amount: 2,
      unit: '1 bottle (295 ml)',
    });

    const milkGlasses = food({
      ...drink,
      units: [{ label: 'glasses', grams: null, ml: 250 }],
    });
    expect(resolveRequestedPortionForFood(milkGlasses, { amount: 2, unit: 'glass' })).toEqual({
      amount: 2,
      unit: 'glasses',
    });

    // Rejects conflicting unit sizes even when one label is an exact match (M3).
    const conflictingExactAndAnnotated = food({
      ...cadburyPer100g,
      units: [
        { label: 'bar', grams: 20, ml: null },
        { label: '1 bar (45 g)', grams: 45, ml: null },
      ],
    });
    expect(resolveRequestedPortionForFood(conflictingExactAndAnnotated, { amount: 1, unit: 'bar' })).toBeNull();

    const conflictingDuplicateLabels = food({
      ...cadburyPer100g,
      units: [
        { label: 'bar', grams: 20, ml: null },
        { label: 'bar', grams: 45, ml: null },
      ],
    });
    expect(resolveRequestedPortionForFood(conflictingDuplicateLabels, { amount: 1, unit: 'bar' })).toBeNull();

    // Accepts duplicate/annotated labels when they agree on the exact same weight.
    const agreeingBarLabels = food({
      ...cadburyPer100g,
      units: [
        { label: 'bar', grams: 36, ml: null },
        { label: '1 bar (36 g)', grams: 36, ml: null },
      ],
    });
    expect(resolveRequestedPortionForFood(agreeingBarLabels, { amount: 2, unit: 'bar' })).toEqual({
      amount: 2,
      unit: 'bar',
    });
  });
});
