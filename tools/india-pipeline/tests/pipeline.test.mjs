import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessCoverage, calculate, explicitMass, ingredientEvidence, ingredientIndex } from '../src/nutrition.mjs';
import { parseRecipeDbDetails, NUTRIENTS } from '../src/sources.mjs';
import { validateDecisions } from '../src/opencode.mjs';

const fullProfile = {
  id: 'ifct:test',
  name: 'Lentils, brown',
  aliases: ['Brown masoor'],
  per100g: {
    kcal: 350, protein_g: 24, carbs_g: 60, fat_g: 1, fiber_g: 10,
    sugar_g: null, sat_fat_g: 0.3, sodium_mg: 0, calcium_mg: 22, iron_mg: 7, potassium_mg: 650,
  },
};
const index = ingredientIndex([fullProfile]);
const sourceLine = (raw, name = raw, state = '') => ({ raw, name, state, quantity: '', unit: '' });
const recipe = { name: 'Dal', servings: 4 };

test('extracts only explicit mass and accepts mixed fractions', () => {
  assert.deepEqual(explicitMass(sourceLine('1½ kg brown masoor')), { grams: 1500, name: 'brown masoor' });
  assert.deepEqual(explicitMass(sourceLine('0.5g brown masoor')), { grams: 0.5, name: 'brown masoor' });
  assert.deepEqual(explicitMass(sourceLine('50 Grams of brown masoor')), { grams: 50, name: 'brown masoor' });
  assert.deepEqual(explicitMass(sourceLine('2 Tea Spoon of Brown masoor')), { grams: null, name: 'Brown masoor' });
  for (const line of ['1 cup brown masoor', 'to taste salt', '1–2 g brown masoor']) {
    assert.equal(explicitMass(sourceLine(line)).grams, null);
  }
});

test('applies documented yield and retention and preserves each missing or zero nutrient', () => {
  const line = sourceLine('100 g brown masoor');
  const lines = ingredientEvidence([line], index, { 0: { raw: line.raw, retention: { iron_mg: 0.5 } } });
  const result = calculate(recipe, lines, index, { cookedYieldG: 250 });
  assert.equal(result.basis, 'per_100g');
  assert.equal(result.values.kcal, 140);
  assert.equal(result.values.protein_g, 9.6);
  assert.equal(result.values.iron_mg, 1.4);
  assert.equal(result.values.sugar_g, null);
  assert.equal(result.values.sodium_mg, 0);
  assert.equal(result.servingGrams, 62.5);
  assert.deepEqual(assessCoverage([{ dishId: 'dal', result }, { dishId: 'dal', result }]), {
    dishNames: 1, core: 1, all11: 0, calculated: 1,
  });
});

test('flags missing gram weights, raw vs. cooked ambiguity, and frying', () => {
  const noMass = ingredientEvidence([sourceLine('Brown masoor')], index);
  assert.equal(calculate(recipe, noMass, index).method, 'unresolved');
  const cooked = ingredientEvidence([sourceLine('Brown masoor', 'Brown masoor', 'boiled')], index);
  assert.equal(cooked[0].profileId, null);
  assert.throws(() => ingredientEvidence([sourceLine('Brown masoor')], index, { 0: { raw: 'Stale line' } }),
    /does not match/);
  const grams = ingredientEvidence([sourceLine('100 g brown masoor')], index);
  assert.equal(calculate({ ...recipe, name: 'Masoor pakora' }, grams, index).method, 'unresolved');
  assert.equal(calculate({ ...recipe, name: 'Masoor pakora' }, grams, index, { preparationReviewed: true }).method,
    'ingredient_sum');
});

test('uses a documented whole-dish estimate only with coverage and a serving count', () => {
  const totals = Object.fromEntries(NUTRIENTS.map(key => [key, fullProfile.per100g[key]]));
  const estimate = { coverage: 1, totals };
  const result = calculate({ ...recipe, estimate }, [], index);
  assert.equal(result.method, 'published_estimate');
  assert.equal(result.basis, 'per_serving');
  assert.equal(result.values.kcal, 87.5);
  assert.equal(result.servingGrams, null);
  assert.equal(calculate({ ...recipe, servings: null, estimate }, [], index).method, 'unresolved');
  assert.equal(calculate({ ...recipe, estimate: { ...estimate, coverage: 0.8 } }, [], index).method, 'unresolved');
});

test('parses the ingredient grid and keeps the source cuisine', () => {
  const html = `<span class="title"><strong>Cuisine</strong></span><p>Asian &gt;&gt; Indian Subcontinent &gt;&gt; Indian</p>
    <table><tr><th>Nutrient</th><th>Quantity</th></tr></table>
    <table><tr><th>Ingredient Name</th><th>Quantity</th><th>Unit</th><th>State</th></tr>
    <tr><td><a>red onion</a></td><td>1/2</td><td>cup</td><td>sliced</td></tr></table>`;
  assert.deepEqual(parseRecipeDbDetails(html), {
    lines: [{ raw: '1/2 cup red onion sliced', name: 'red onion', state: 'sliced', quantity: '1/2', unit: 'cup' }],
    cuisine: 'Asian >> Indian Subcontinent >> Indian',
  });
});

test('accepts only a candidate from the task shortlist or an explicit abstention', () => {
  const tasks = [
    { taskId: 'one', candidates: [{ id: 'ifct:a', name: 'Onion' }] },
    { taskId: 'two', candidates: [{ id: 'ifct:b', name: 'Tomato' }] },
  ];
  const decisions = [
    { taskId: 'one', profileId: 'ifct:b', reason: 'Cross-task candidate' },
    { taskId: 'one', profileId: 'ifct:a', reason: 'Listed alias', grams: 999 },
    { taskId: 'two', profileId: null, reason: 'Uncertain' },
    { taskId: 'unknown', profileId: null, reason: 'Unknown task' },
  ];
  assert.deepEqual(validateDecisions({ decisions }, tasks), [
    { taskId: 'one', profileId: 'ifct:a', reason: 'Listed alias' },
    { taskId: 'two', profileId: null, reason: 'Uncertain' },
  ]);
});
