import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadReferenceDb } from '../src/referenceDb.mjs';
import { calculateAndVerifyRow } from '../src/nutritionEngine.mjs';

const USDA_DIR = '../../india-pipeline/dist/sources/sr-legacy/FoodData_Central_sr_legacy_food_csv_2018-04';
const IFCT_CSV = '../../india-pipeline/dist/sources/ifct.csv';

let refDb;

describe('world-pipeline v3 referenceDb & universal math engine', () => {
  before(async () => {
    refDb = await loadReferenceDb({
      usdaDir: fileURLToPath(new URL(USDA_DIR, import.meta.url)),
      ifctCsv: fileURLToPath(new URL(IFCT_CSV, import.meta.url)),
    });
  });

  after(() => {
    refDb?.close();
  });

  it('loads all USDA SR Legacy + IFCT 2017 profiles with water_g and official USDA portions', () => {
    assert.ok(refDb.profiles.size >= 8300, `expected >= 8300 profiles, got ${refDb.profiles.size}`);
    const tomato = refDb.getFood('fdc:170457');
    assert.ok(tomato.values.water_g > 90);
    assert.ok(tomato.portions.some(p => /cherry/i.test(p.label)), 'expected cherry tomato portion weight');

    const ladyfinger = refDb.searchFoods('ladyfingers cookie', 5);
    assert.ok(ladyfinger.some(f => /ladyfingers/i.test(f.name)), 'expected ladyfinger cookies in search');

    const paneer = refDb.getFood('ifct:L003');
    assert.ok(paneer.values.sugar_g > 5 && paneer.values.water_g > 30);
  });

  it('guarantees water-physics serving_g >= macro mass on low-moisture confections (Buckeye Balls)', () => {
    const recipe = {
      canonical_name: 'Buckeye Balls',
      cuisine: 'US',
      servings: 24,
      ingredients: ['1 cup peanut butter', '1/2 cup butter', '3 cups powdered sugar', '12 oz semisweet chocolate chips'],
    };
    const res = calculateAndVerifyRow(recipe, {
      servings: 24,
      category: 'dessert_sweet',
      cooking_method: 'raw_or_blended',
      unmeasured_salt: false,
      ingredients: [
        { source_index: 0, raw: '1 cup peanut butter', role: 'consumed', profile_id: 'fdc:172470', grams: 258 },
        { source_index: 1, raw: '1/2 cup butter', role: 'consumed', profile_id: 'fdc:173410', grams: 113 },
        { source_index: 2, raw: '3 cups powdered sugar', role: 'consumed', profile_id: 'fdc:169656', grams: 360 },
        { source_index: 3, raw: '12 oz semisweet chocolate chips', role: 'consumed', profile_id: 'fdc:170273', grams: 340 },
      ],
    }, refDb);
    assert.equal(res.verified, true, res.errors.join('; '));
    const ps = res.result.per_serving;
    const macroMass = ps.protein_g + ps.carbs_g + ps.fat_g;
    assert.ok(res.result.serving_g >= macroMass, `serving_g (${res.result.serving_g}) must be >= macroMass (${macroMass})`);
    assert.equal(res.result.all_dispositions.length, 4);
  });

  it('enforces numeric serving-count fidelity and allows choosing between conflicting archive servings', () => {
    const recipe = {
      canonical_name: 'Beef Nilaga',
      cuisine: 'Filipino',
      servings: 5,
      ingredients: ['1.5 kg beef short ribs', '2 potatoes'],
    };
    const bad = calculateAndVerifyRow(recipe, {
      servings: 8,
      category: 'curry_stew',
      cooking_method: 'simmered_stew',
      unmeasured_salt: false,
      ingredients: [
        { source_index: 0, raw: '1.5 kg beef short ribs', role: 'consumed', profile_id: 'fdc:171797', grams: 1500 },
        { source_index: 1, raw: '2 potatoes', role: 'consumed', profile_id: 'fdc:170026', grams: 340 },
      ],
    }, refDb);
    assert.equal(bad.verified, false);
    assert.ok(bad.errors.some(e => e.startsWith('serving_fidelity_error')));

    const conflictRecipe = { ...recipe, archive_servings: 8, archive_yield_conflict: true };
    const okConflict = calculateAndVerifyRow(conflictRecipe, {
      servings: 8,
      category: 'curry_stew',
      cooking_method: 'simmered_stew',
      unmeasured_salt: false,
      ingredients: [
        { source_index: 0, raw: '1.5 kg beef short ribs', role: 'consumed', profile_id: 'fdc:171797', grams: 1500 },
        { source_index: 1, raw: '2 potatoes', role: 'consumed', profile_id: 'fdc:170026', grams: 340 },
      ],
    }, refDb);
    assert.equal(okConflict.verified, true, okConflict.errors.join('; '));
  });

  it('models deep_fry_bath and marinade_discarded retention physics and caps absorbed oil at listed grams', () => {
    const recipe = {
      canonical_name: 'Crispy Fried Chicken',
      cuisine: 'US',
      servings: 4,
      archive_servings: 4,
      archive_kcal: 1500,
      ingredients: ['1.5 lb boneless skinless chicken breast', '1/2 cup buttermilk', '1/2 cup flour', '3 cups vegetable oil for deep frying', '1 tsp salt'],
    };
    const res = calculateAndVerifyRow(recipe, {
      servings: 4,
      category: 'main_dish',
      cooking_method: 'deep_fried',
      unmeasured_salt: false,
      ingredients: [
        { source_index: 0, raw: '1.5 lb boneless skinless chicken breast', role: 'consumed', profile_id: 'fdc:171077', grams: 680 },
        { source_index: 1, raw: '1/2 cup buttermilk', role: 'marinade_discarded', profile_id: 'fdc:172225', grams: 122 },
        { source_index: 2, raw: '1/2 cup flour', role: 'consumed', profile_id: 'fdc:169761', grams: 62.5 },
        { source_index: 3, raw: '3 cups vegetable oil for deep frying', role: 'deep_fry_bath', profile_id: 'fdc:172336', grams: 655 },
        { source_index: 4, raw: '1 tsp salt', role: 'consumed', profile_id: 'fdc:173468', grams: 6 },
      ],
    }, refDb);
    assert.equal(res.verified, true, res.errors.join('; '));
    assert.ok(res.result.per_serving.kcal > 350 && res.result.per_serving.kcal < 550);
    assert.ok(res.assumptions.some(a => /deep-frying oil absorption/i.test(a)));
    assert.ok(res.assumptions.some(a => /18% surface retention/i.test(a)));

    // Small oil bath (5g listed) cannot absorb >5g
    const smallOil = calculateAndVerifyRow(
      { canonical_name: 'Pan Chicken', cuisine: 'US', servings: 1, ingredients: ['200 g chicken breast', '5 g canola oil'] },
      {
        servings: 1,
        category: 'main_dish',
        cooking_method: 'deep_fried',
        ingredients: [
          { source_index: 0, raw: '200 g chicken breast', role: 'consumed', profile_id: 'fdc:171077', grams: 200 },
          { source_index: 1, raw: '5 g canola oil', role: 'deep_fry_bath', profile_id: 'fdc:172336', grams: 5 },
        ],
      },
      refDb,
    );
    assert.equal(smallOil.verified, true, smallOil.errors.join('; '));
    const oilComp = smallOil.result.components.find(c => c.role === 'deep_fry_bath');
    assert.equal(oilComp.grams, 5, 'absorbed oil must never exceed listed oil grams');
  });

  it('enforces source completeness and valid USDA/IFCT profile IDs without arbitrary sodium or archive blocks', () => {
    const missingLine = calculateAndVerifyRow(
      { canonical_name: 'Two Items', cuisine: 'US', servings: 1, ingredients: ['200 g chicken', '1 tbsp oil'] },
      {
        servings: 1,
        category: 'main_dish',
        cooking_method: 'sauteed',
        ingredients: [
          { source_index: 0, raw: '200 g chicken', role: 'consumed', profile_id: 'fdc:171077', grams: 200 },
        ],
      },
      refDb,
    );
    assert.equal(missingLine.verified, false);
    assert.ok(missingLine.errors.some(e => e.startsWith('missing_source_line')));

    const fakeProfile = calculateAndVerifyRow(
      { canonical_name: 'Fake Food', cuisine: 'US', servings: 1, ingredients: ['200 g chicken'] },
      {
        servings: 1,
        category: 'main_dish',
        cooking_method: 'baked_roasted',
        ingredients: [
          { source_index: 0, raw: '200 g chicken', role: 'consumed', profile_id: 'fdc:999999999', grams: 200 },
        ],
      },
      refDb,
    );
    assert.equal(fakeProfile.verified, false);
    assert.ok(fakeProfile.errors.some(e => e.startsWith('invalid_profile_id')));

    // High-sodium ramen / differing publisher archive calories are NOT arbitrarily rejected
    const saltyRamen = calculateAndVerifyRow(
      { canonical_name: 'Tonkotsu Ramen', cuisine: 'Japanese', servings: 1, archive_servings: 1, archive_kcal: 800, ingredients: ['200 g chicken', '10 g salt'] },
      {
        servings: 1,
        category: 'soup',
        cooking_method: 'simmered_stew',
        ingredients: [
          { source_index: 0, raw: '200 g chicken', role: 'consumed', profile_id: 'fdc:171077', grams: 200 },
          { source_index: 1, raw: '10 g salt', role: 'consumed', profile_id: 'fdc:173468', grams: 10 },
        ],
      },
      refDb,
    );
    assert.equal(saltyRamen.verified, true, saltyRamen.errors.join('; '));
  });
});
