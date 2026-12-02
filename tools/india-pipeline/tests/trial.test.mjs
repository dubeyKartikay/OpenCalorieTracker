import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRecipeCards } from '../src/captureEvidence.mjs';
import { plausibleMacros, publisherIssue, sameTitle, servingsFor } from '../src/trialPlans.mjs';

test('captures a recipe with weighed ingredients even when its publisher has no nutrition card', () => {
  const [card] = parseRecipeCards(`<script type="application/ld+json">
    {"@type":"Recipe","name":"Milk drink","recipeYield":"4 servings",
    "recipeIngredient":["200 g whole milk"]}
    </script>`);
  assert.deepEqual(card.ingredients, ['200 g whole milk']);
  assert.equal(servingsFor(card.recipeYield), 4);
  assert.equal(servingsFor(['1 loaf', '12 servings']), 12);
  assert.equal(servingsFor('4-6 servings'), null);
  assert.equal(servingsFor('2 cups'), null);
});

test('holds publisher labels with implausible portions or substantial ingredient omissions', () => {
  const values = { kcal: 202, protein_g: 2, fat_g: 15, carbs_g: 17, fiber_g: 3 };
  assert.equal(publisherIssue(values, [], { columns: [
    { label: '2 (0g) sunflower oil', values: { kcal: null } },
  ] }), 'Publisher table omits a main ingredient or cooking fat');
  assert.equal(publisherIssue(values, ['2 cans chickpeas']), 'Publisher macros are low for the listed canned pulses');
  assert.equal(publisherIssue({
    kcal: 1609, protein_g: 48, carbs_g: 131, fat_g: 107, fiber_g: 26,
  }, []), 'Publisher serving is unusually high in calories');
});

test('checks publisher title matching and rejects incompatible servings and macros', () => {
  assert.ok(sameTitle('Onion-Stuffed Flat Bread', 'Onion Stuffed Flat Bread Recipe'));
  assert.ok(!sameTitle('Coconut Rice Pudding', 'Coconut Rice'));
  const values = { kcal: 200, protein_g: 8, fat_g: 8, carbs_g: 24, fiber_g: 4 };
  assert.ok(plausibleMacros(values));
  assert.ok(!plausibleMacros({ ...values, kcal: 1000 }));
  assert.ok(!plausibleMacros({ ...values, fiber_g: 25.5 }));
});
