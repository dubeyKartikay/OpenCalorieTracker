import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyReviewedMatches, recoverIngredients, resolveIngredient, servingRange } from '../src/ingredientRecovery.mjs';
import { resolveEvidence } from '../src/recipeEvidence.mjs';

const values = (kcal, protein_g, carbs_g, fat_g) => ({ kcal, protein_g, carbs_g, fat_g });
const profiles = new Map([
  ['fdc:172336', { name: 'Oil, canola', values: values(884, 0, 0, 100),
    units: [{ label: '1 tbsp', grams: 14 }, { label: '1 tsp', grams: 4.5 }] }],
  ['fdc:170000', { name: 'Onions, raw', values: values(40, 1.1, 9, 0.1),
    units: [{ label: '1 cup, chopped', grams: 160 }, { label: '1 medium', grams: 110 }] }],
  ['fdc:171077', { name: 'Raw boneless chicken breast', values: values(120, 22.5, 0, 2.6) }],
  ['fdc:173801', { name: 'Chickpeas, canned, drained and rinsed', values: values(138, 7, 22, 3),
    units: [{ label: '1 can drained, rinsed', grams: 254 }] }],
  ['fdc:170859', { name: 'Cream, fluid, heavy whipping', values: values(340, 2, 3, 36),
    units: [{ label: '1 cup, whipped', grams: 120 }, { label: '1 cup, fluid', grams: 238 }] }],
]);
const index = { exact: new Map() };
const source = 'https://example.org/recipe';

test('parses cookbook measurements without confusing package and edible weight', () => {
  assert.equal(resolveIngredient('Oil - 1½ tablespoons', index, profiles).grams, 21);
  assert.equal(resolveIngredient('½ cup onions, chopped', index, profiles).grams, 80);
  assert.match(resolveIngredient('11/2 cups chopped onions', index, profiles).issue, /Ambiguous compact mixed fraction/);
  assert.equal(resolveIngredient('2 medium onions', index, profiles).grams, 220);
  assert.equal(resolveIngredient('250g skinless chicken breast', index, profiles).grams, 250);
  assert.equal(resolveIngredient('3 (15 ounce) cans chickpeas, drained and rinsed', index, profiles).grams, 762);
  assert.ok(resolveIngredient('2 (15 ounce) cans chickpeas', index, profiles).issue);
  assert.ok(resolveIngredient('250 g chicken breast (bone in)', index, profiles).issue);
  assert.equal(resolveIngredient('¾ cup fresh cream', index, profiles).grams, 178.5);
  assert.equal(resolveIngredient('¾ cup whipped cream', index, profiles).grams, 90);
});

test('reads published serving, piece, volume and weight yields with their original meaning', () => {
  assert.deepEqual(servingRange('4–6 serving(s)'), { low: 4, high: 6, piece: false });
  assert.deepEqual(servingRange(['2', '2 Dozen']), { low: 24, high: 24, piece: true });
  assert.deepEqual(servingRange('1 ½ cups'), { low: 1.5, high: 1.5, piece: 'cup' });
  assert.deepEqual(servingRange('500 Grams yield'), { low: 500, high: 500, piece: true, byMass: true });
});

test('combines repeated ingredients, propagates unknown salt, and checks estimate bounds', () => {
  const card = { recipeYield: '4 servings', instructions: 'Cook together.',
    ingredients: ['250 g chicken breast', '1 tbsp oil', '1 tbsp oil', 'Salt to taste'] };
  const { plan } = recoverIngredients(card, source, 'Chicken', index, profiles);
  assert.deepEqual(plan.ingredients, [['fdc:171077', 250], ['fdc:172336', 28]]);
  assert.equal(plan.measurements.length, 4);
  const result = resolveEvidence(plan, {}, {}, profiles);
  assert.equal(result.method, 'standard_recipe_estimate');
  assert.equal(result.values.sodium_mg, null);
  assert.ok(result.estimate.low < result.values.kcal && result.estimate.high > result.values.kcal);
  assert.ok(!recoverIngredients({ ...card, instructions: 'Deep-fry in a pot of oil.' }, source, 'Chicken', index, profiles).plan);
});

test('bounds a trace spice and leaves a material unmatched quantity unresolved', () => {
  const card = { recipeYield: '4 servings', instructions: 'Cook together.',
    ingredients: ['250 g chicken breast', '1 tbsp oil', '1 pinch asafoetida'] };
  const { plan } = recoverIngredients(card, source, 'Chicken', index, profiles);
  assert.ok(plan.estimateCheck.uncountedKcal > 0);
  assert.ok(plan.unknown.includes('sodium_mg'));
  assert.ok(!recoverIngredients({ ...card,
    ingredients: ['250 g chicken breast', '1 tablespoon asafoetida'] }, source, 'Chicken', index, profiles).plan);
});

test('uses a reviewed model match while still requiring a source measurement', () => {
  const refs = new Map(profiles);
  const review = { ingredientName: 'pyaz', profileId: 'fdc:170000',
    model: 'models/deepseek-v4.1-flash', review: 'Pyaz means onion.' };
  assert.ok(resolveIngredient('2 medium pyaz', index, refs).issue);
  assert.throws(() => applyReviewedMatches(refs, [{ ...review, profileId: 'fdc:999999' }]), /Unknown reviewed profile/);
  applyReviewedMatches(refs, [review]);
  const result = resolveIngredient('2 medium pyaz', index, refs);
  assert.equal(result.grams, 220);
  assert.equal(result.matchReview.model, review.model);
  assert.ok(resolveIngredient('pyaz', index, refs).issue);
});
