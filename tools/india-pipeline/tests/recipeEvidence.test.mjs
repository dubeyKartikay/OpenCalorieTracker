import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { foodTable, resolveEvidence } from '../src/recipeEvidence.mjs';
import { readIfct } from '../src/sources.mjs';

const source = 'https://www.food.com/recipe/paneer-test-123';
const snapshot = {
  url: 'https://www.food.com/recipe/nutrition?rid=123',
  rows: [
    ['', '500 g (0g) paneer', '1 cup (200g) gravy', 'Total', '1 serving'],
    ['Calories', 'n/a', '100', '100', '25'],
    ['Protein (g)', 'n/a', '2', '2', '0.5'],
    ['Carbohydrates (g)', 'n/a', '8', '8', '2'],
    ['Total Fat (g)', 'n/a', '7', '7', '1.75'],
  ],
};
const tables = { 123: snapshot };
const profiles = new Map([['paneer', {
  name: 'Paneer', source: 'https://example.org/composition', profileId: 'fixture:paneer',
  values: { kcal: 260, protein_g: 19, carbs_g: 6, fat_g: 18 },
}]]);

test('calculates corrected nutrition when the publisher omits a weighed main ingredient', () => {
  const plan = { mode: 'table', source, tableId: '123', basis: { servings: 4 }, add: [],
    replace: { '500 g (0g) paneer': ['paneer', 500] }, unknown: [], note: 'Restore the weighed paneer' };
  const result = resolveEvidence(plan, {}, tables, profiles);
  assert.equal(result.values.kcal, 350);
  assert.equal(result.values.protein_g, 24.25);
  assert.equal(result.values.sodium_mg, null);
  assert.equal(result.components[0].replaces, '500 g (0g) paneer');
  assert.equal(result.tableSource, snapshot.url);
  assert.throws(() => resolveEvidence({ ...plan, replace: {} }, {}, tables, profiles), /Missing core coverage/);
  assert.throws(() => resolveEvidence({ ...plan, source: source.replace('123', '999') }, {}, tables, profiles),
    /does not match/);
});

test('accepts only a publisher table with an explicit serving column', () => {
  assert.equal(foodTable(snapshot).serving.kcal, 25);
  assert.throws(() => foodTable({ rows: [snapshot.rows[0].slice(0, -1)] }), /explicit batch and serving/);
});

const completeTable = { ...snapshot, rows: snapshot.rows.map(row => row.map(cell =>
  cell === 'n/a' ? '0' : cell.replace('(0g)', '(500g)'))) };
const pagePlan = { mode: 'page', source, tableId: '123', note: 'Four ratings-independent servings', unknown: [] };
const matchingCard = {
  recipeYield: '4 servings',
  nutrition: { calories: '25 kcal', proteinContent: '0.5 g', carbohydrateContent: '2 g', fatContent: '1.75 g' },
};
const resultWithCard = (plan, card, table = completeTable, ingredientResult) =>
  resolveEvidence(plan, { [source]: { recipes: [card] } }, { 123: table }, profiles, ingredientResult);

test('prefers the published serving when sources agree and falls back when they disagree', () => {
  assert.equal(resultWithCard(pagePlan, matchingCard).method, 'source_recipe_nutrition');
  const conflictingCard = { ...matchingCard, nutrition: { ...matchingCard.nutrition, carbohydrateContent: '25 g' } };
  const unresolved = resultWithCard(pagePlan, conflictingCard);
  assert.equal(unresolved.values, null);
  assert.equal(unresolved.publisherConflicts[0].name, 'carbs_g');
  const fallback = { mode: 'ingredients', source, basis: { servings: 4 },
    ingredients: [['paneer', 500]], unknown: [], note: 'Weighed paneer' };
  const calculated = resultWithCard({ ...pagePlan, fallback }, conflictingCard);
  assert.equal(calculated.method, 'ingredient_sum');
  assert.equal(calculated.values.kcal, 325);
});

test('holds back a publisher that agrees with itself but drops a weighed ingredient', () => {
  const result = resultWithCard(pagePlan, matchingCard, snapshot);
  assert.equal(result.values, null);
  assert.deepEqual(result.publisherOmissions, ['500 g (0g) paneer']);
  const ingredientResult = { method: 'ingredient_sum', values: { kcal: 325 }, issues: [] };
  assert.equal(resultWithCard(pagePlan, matchingCard, snapshot, ingredientResult).values.kcal, 325);
});

test('requires a serving description for a manually transcribed label', () => {
  const plan = { mode: 'page', source, note: 'Food values transcribed from the recipe', unknown: [],
    labelValues: { kcal: 325, protein_g: 18, carbs_g: 42, fat_g: 10 } };
  assert.equal(resolveEvidence(plan, {}, {}, profiles).values, null);
  const label = resolveEvidence({ ...plan, servingDescription: 'One of four equal slices' }, {}, {}, profiles);
  assert.equal(label.method, 'source_recipe_nutrition');
});

test('exports reasonable estimates and holds back large changes in assumed cooked weight', () => {
  const plan = { mode: 'ingredients', source, basis: { yieldGrams: 500 }, ingredients: [['paneer', 500]],
    estimated: true, note: 'Reviewed amounts', unknown: [] };
  const resolveWithYields = (...yields) => resolveEvidence({ ...plan, estimateCheck: {
    note: 'Checked plausible weights',
    scenarios: yields.map(yieldGrams => ({ basis: { yieldGrams }, grams: {} })),
  } }, {}, {}, profiles);
  assert.equal(resolveEvidence(plan, {}, {}, profiles).values, null);
  const acceptable = resolveWithYields(490, 525);
  assert.equal(acceptable.method, 'standard_recipe_estimate');
  assert.equal(Math.round(acceptable.estimate.high), 265);
  assert.match(resolveWithYields(350, 525).issues[0], /more than 25%/);
});

test('adds IFCT fibre once and preserves uncertainty about unconfirmed zeroes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'india-ifct-'));
  const path = join(directory, 'ifct.csv');
  try {
    await writeFile(path, [
      'code,name,lang,enerc,protcnt,choavldf,fatce,fibtg,fasat,na,ca,fe,k',
      'A015,Rice,,1400,7,78,1,3,0,0,0,0,0',
      'A016,Other ingredient,,100,1,2,1,0,0,0,0,0,0',
      'L003,Paneer,,1000,18,12,17,0,0,0,0,0,0',
    ].join('\n'));
    const [rice, unknown, paneer] = await readIfct(path);
    assert.equal(rice.per100g.carbs_g, 81);
    assert.equal(rice.availableCarbsPer100g, 78);
    assert.equal(unknown.per100g.carbs_g, null);
    assert.equal(paneer.per100g.carbs_g, 12);
    assert.equal(paneer.per100g.fiber_g, 0);
  } finally {
    await unlink(path);
    await rmdir(directory);
  }
});
