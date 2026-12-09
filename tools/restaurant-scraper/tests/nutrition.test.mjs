import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNutrition } from '../src/nutrition.mjs';

test('parses Paradise-style description', () => {
  const result = parseNutrition('Plain Naan contains Carbs 82.98g, Fats 2g, Proteins 10.88g, 398 Kcal. Contains Wheat.');
  assert.equal(result.fields.kcal, 398);
  assert.equal(result.fields.carbs_g, 82.98);
  assert.equal(result.fields.protein_g, 10.88);
  assert.equal(result.fields.fat_g, 2);
  assert.deepEqual(result.fields.allergens.normalized, ['gluten']);
  assert.equal(result.confidence, 'high');
});

test('parses Magicpin-style label with added sugar', () => {
  const result = parseNutrition('Per Serve Size (ml/ gm) 80 Energy (kcal) 283 Protein (in grams) 5.95 Carbohydrate (in grams) 43 Added Sugar 2.94 Fats (in grams) 9.69');
  assert.equal(result.fields.kcal, 283);
  assert.equal(result.fields.protein_g, 5.95);
  assert.equal(result.fields.carbs_g, 43);
  assert.equal(result.fields.fat_g, 9.69);
  assert.equal(result.fields.added_sugar_g, 2.94);
  assert.equal(result.fields.sugar_g, null);
});

test('parses Zomato-style gram labels', () => {
  const result = parseNutrition('Carbohydrate-grams/miligrams 46.0 g Fat-grams/miligrams-33.8 g Protein-grams/miligrams 12.8 g Calorie-KiloCalorie (KCAL) 539.4 kcal Contains: NUTS');
  assert.equal(result.fields.kcal, 539.4);
  assert.equal(result.fields.carbs_g, 46);
  assert.equal(result.fields.fat_g, 33.8);
  assert.equal(result.fields.protein_g, 12.8);
  assert.deepEqual(result.fields.allergens.normalized, ['tree_nuts']);
});

test('parses calories-first text without misreading a package count', () => {
  const result = parseNutrition('Box of 3 Calories -1209 kcal proteins -21.39 gm fats -60.36 gm carbs -145.05 gm sugar -48.12 gm');
  assert.equal(result.fields.kcal, 1209);
  assert.equal(result.fields.protein_g, 21.39);
  assert.equal(result.fields.fat_g, 60.36);
  assert.equal(result.fields.carbs_g, 145.05);
  assert.equal(result.fields.atwater.consistent, true);
});

test('parses CCD-style serving size and dashed energy', () => {
  const result = parseNutrition('Serving Size(gm/ml) - 350, Energy (kcal) - 311.96, Contains Milk.');
  assert.equal(result.fields.kcal, 311.96);
  assert.equal(result.fields.serving_grams, null);
  assert.ok(result.flags.includes('serving_unit_ambiguous'));
  assert.deepEqual(result.fields.allergens.normalized, ['milk']);
});

test('parses Chai Point-style calories and allergen', () => {
  const result = parseNutrition('Calories : 125,Allergens : Milk');
  assert.equal(result.fields.kcal, 125);
  assert.deepEqual(result.fields.allergens.normalized, ['milk']);
});

test('parses Barista-style pipe-separated macros and serving', () => {
  const result = parseNutrition('(490 kcal | protein 23.25g | carbs 50g | fat 6g | 220g)');
  assert.equal(result.fields.kcal, 490);
  assert.equal(result.fields.protein_g, 23.25);
  assert.equal(result.fields.carbs_g, 50);
  assert.equal(result.fields.fat_g, 6);
  assert.equal(result.fields.serving_grams, 220);
});

test('parses McDonald’s-style full label', () => {
  const result = parseNutrition('Energy (kCal) 402.05 Protein (g) 10.22 Total fat (g) 20.1 Saturated Fat (g) 6.2 Total carbohydrate (g) 42.1 Total Sugars (g) 5.0 Sodium (mg) 500');
  assert.equal(result.fields.kcal, 402.05);
  assert.equal(result.fields.protein_g, 10.22);
  assert.equal(result.fields.fat_g, 20.1);
  assert.equal(result.fields.sat_fat_g, 6.2);
  assert.equal(result.fields.carbs_g, 42.1);
  assert.equal(result.fields.sugar_g, 5);
  assert.equal(result.fields.sodium_mg, 500);
});

test('detects per-100g basis', () => {
  const result = parseNutrition('Per 100g: Energy 250 kcal, Protein 12.5 g, Carbohydrate 30 g, Fat 8 g');
  assert.equal(result.fields.basis, 'per_100g');
  assert.ok(result.flags.includes('basis_per_100g'));
});

test('calculates kcal when only macros are present', () => {
  const result = parseNutrition('Protein 10g Carbohydrate 20g Fat 5g');
  assert.equal(result.fields.kcal, 165);
  assert.equal(result.fields.kcal_source, 'calculated');
  assert.ok(result.flags.includes('kcal_calculated_from_macros'));
});

test('returns low confidence when no nutrition is present', () => {
  const result = parseNutrition('A delicious paneer dish served with rice.');
  assert.equal(result.fields.kcal, null);
  assert.equal(result.confidence, 'low');
});

test('captures a scoop size and flags multiple serving variants', () => {
  const result = parseNutrition('Small Scoop (118ml)-181.8 kcal / Regular Scoop (180ml) 297.5 kcal / Double Scoop (236ml) 390 kcal');
  assert.equal(result.fields.kcal, 181.8);
  assert.equal(result.fields.serving_description, '118 ml');
  assert.equal(result.fields.serving_grams, null);
  assert.ok(result.flags.includes('multiple_serving_variants'));
});

test('captures Serve 1 (250 ML) and calories-first label', () => {
  const result = parseNutrition('Serve 1 (250 ML) | Calories 270');
  assert.equal(result.fields.kcal, 270);
  assert.equal(result.fields.serving_description, '250 ML');
  assert.equal(result.fields.serving_grams, null);
});

test('captures a leading volume from a Swiggy description', () => {
  const result = parseNutrition('200 ml | Hot water and espresso. [Energy: 23 kcal, Protein: 1.31g, Carbohydrates: 4.37g, Fat: 0.23g]');
  assert.equal(result.fields.kcal, 23);
  assert.equal(result.fields.serving_description, '200 ml');
  assert.ok(!result.flags.includes('serving_unit_ambiguous'));
});

test('repairs a decimal broken by a space', () => {
  const result = parseNutrition('Nutritional info per 100g : kcal:282. 7, fat (g):12. 3, sugars (g):28. 6, protein (g):5. 3');
  assert.equal(result.fields.kcal, 282.7);
  assert.equal(result.fields.fat_g, 12.3);
  assert.equal(result.fields.protein_g, 5.3);
});

test('flags an Atwater mismatch', () => {
  const result = parseNutrition('490 kcal protein 1g carbs 5g fat 1g');
  assert.equal(result.fields.kcal, 490);
  assert.equal(result.fields.atwater.consistent, false);
  assert.ok(result.flags.some(flag => flag.startsWith('atwater_mismatch')));
});
