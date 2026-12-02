import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptReview, evaluateEstimate, selectTasks } from '../src/estimateFallback.mjs';
import { ingredientIndex } from '../src/nutrition.mjs';
import { resolveEvidence } from '../src/recipeEvidence.mjs';
import { dishReference, localEstimate, modelEstimate } from '../src/recipeEstimates.mjs';

const profileId = 'fdc:171077';
const profiles = new Map([[profileId, { name: 'Chicken breast', source: 'https://example.org/reference',
  values: { kcal: 120, protein_g: 22.5, carbs_g: 0, fat_g: 2.6 } }]]);
const fixed = value => ({ low: value, value, high: value });
const values = { kcal: 72, protein_g: 13.5, carbs_g: 0, fat_g: 1.56 };
const task = { name: 'Poached chicken', source: 'https://example.org/chicken', card: { recipeYield: '4 servings' },
  lines: [{ raw: '240 g chicken breast', known: { id: profileId, low: 240, high: 240 }, references: [{ id: profileId }] }] };
const estimate = { outcome: 'estimate', confidence: 0.96, note: 'Sums the weighed chicken.',
  basis: { kind: 'servings', range: fixed(4), reason: 'Source gives four servings.' },
  ingredients: [{ line: 0, profileId, grams: fixed(240), reason: 'Source gives edible weight.' }], values };
const review = { verdict: 'approve', confidence: 0.92, note: 'Computed independently from the same recipe.', values };

test('exports the lower of the two confidence scores after recalculation and review', () => {
  const evaluated = evaluateEstimate(task, estimate, profiles);
  assert.equal(evaluated.values.kcal, 72);
  const { plan } = acceptReview(evaluated, estimate, review, 'deepseek-fixture');
  const result = resolveEvidence(plan, {}, {}, profiles);
  assert.equal(result.confidence, 0.92);
  assert.equal(result.method, 'standard_recipe_estimate');
  assert.equal(resolveEvidence({ ...plan, modelReview: { ...plan.modelReview, verification: 0.89 } },
    {}, {}, profiles).method, 'unresolved');
});

test('rejects low confidence, unsupported changes, omitted ingredients, and inconsistent verification', () => {
  assert.match(evaluateEstimate(task, { ...estimate, confidence: 0.89 }, profiles).hold, /confidence/);
  assert.match(evaluateEstimate(task, { ...estimate, basis: { ...estimate.basis, range: fixed(6) } }, profiles).hold, /yield/);
  const ingredient = estimate.ingredients[0];
  assert.match(evaluateEstimate(task, { ...estimate, ingredients: [{ ...ingredient, grams: fixed(120) }] }, profiles).hold, /amount/);
  assert.match(evaluateEstimate(task, { ...estimate, ingredients: [{ line: 0, omit: true }] }, profiles).hold, /omission/);
  assert.match(evaluateEstimate(task, { ...estimate, ingredients: [{ ...ingredient, grams: { low: 90, value: 240, high: 390 } }] },
    profiles).hold, /25%/);
  const candidate = evaluateEstimate(task, estimate, profiles);
  assert.match(acceptReview(candidate, estimate, { ...review, values: { ...values, kcal: 130 } }, 'deepseek-fixture').hold, /Verifier figures/);
});

test('queues every variant when a dish already has a rule result and recipe pages are missing', () => {
  const published = { method: 'source_recipe_nutrition', basis: 'per_serving', values };
  const first = { id: 'indic:1', dishId: 'dish:1', name: 'Chicken', ingredientLines: [], record: {}, ruleResult: published };
  const second = { ...first, id: 'recipedb:1', ruleResult: null };
  const tasks = selectTasks({ rows: [], pages: {}, tables: {}, screening: [] },
    { used: new Map([['dish:1', 'indic:1']]), variants: [first, second] }, profiles, ingredientIndex([]), Infinity);
  assert.deepEqual(tasks.map(row => row.recipeId), ['indic:1', 'recipedb:1']);
  assert.ok(tasks.every(row => row.capturedExact === false));
  assert.equal(localEstimate(tasks[0], profiles).values.kcal, values.kcal);
  assert.equal(localEstimate(tasks[1], profiles), null);
  assert.equal(dishReference(tasks[1], () => [{ id: profileId }], profiles).confidence, 0);
});

test('retains a numeric research estimate when verification cannot proceed', () => {
  const rough = { outcome: 'research', basis: 'per_serving', confidence: 0.93, values,
    note: 'Estimated from a comparable recipe.', sources: [task.source] };
  const decision = evaluateEstimate({ ...task, capturedExact: false }, rough, profiles);
  assert.ok(decision.hold);
  const saved = modelEstimate(rough, decision);
  assert.equal(saved.values.kcal, values.kcal);
  assert.equal(saved.modelConfidence, 0.93);
  assert.ok(saved.confidence < 0.9);
});
