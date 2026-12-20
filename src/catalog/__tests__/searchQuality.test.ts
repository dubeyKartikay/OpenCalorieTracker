import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { buildFixturePack, food, meta, resources } from '../../storage/__tests__/fixtures';
import { calculateNutrition } from '../../domain';
import { LibraryRepo } from '../../storage/repos/libraryRepo';
import { foodKey, GLOBAL_FOOD_UNITS_KEY } from '../../storage/repos/shared';
import { normalizeSearchText } from '../fuzzyVocab';
import { parseNutrientIntentQuery } from '../intentQuery';
import { resolveRequestedPortionForFood } from '../quantityQuery';
import { FoodSourceRegistry } from '../registry';

const scope = resources();

describe('search quality, error tolerance, anti-bogus guardrails, and intent queries', () => {
  it('ranks exact and word-boundary matches above mid-word prefixes, stems plurals safely, and preserves Indic scripts', async () => {
    const db = scope.open();
    await buildFixturePack(db, meta('curated'), [
      { food: food({ id: 'egg-plain', name: 'Egg', nutrients: { ...food().nutrients, kcal: 155, protein_g: 13 } }) },
      { food: food({ id: 'egg-salad', name: 'Egg Salad', nutrients: { ...food().nutrients, kcal: 210, protein_g: 9 } }) },
      { food: food({ id: 'eggplant', name: 'Eggplant Parmesan', nutrients: { ...food().nutrients, kcal: 280, protein_g: 11 } }) },
      { food: food({ id: 'roti', name: 'Roti', nutrients: { ...food().nutrients, kcal: 297, protein_g: 9 } }) },
      { food: food({ id: 'roti-2', name: 'Whole Wheat Roti', nutrients: { ...food().nutrients, kcal: 280, protein_g: 10 } }) },
      { food: food({ id: 'rotisserie', name: 'Rotisserie Ham', nutrients: { ...food().nutrients, kcal: 190, protein_g: 22 } }) },
      { food: food({ id: 'hummus', name: 'Hummus', nutrients: { ...food().nutrients, kcal: 166, protein_g: 8 } }) },
      { food: food({ id: 'hummus-2', name: 'Garlic Hummus', nutrients: { ...food().nutrients, kcal: 170, protein_g: 8 } }) },
      { food: food({ id: 'dal-hi', name: 'दाल', nutrients: { ...food().nutrients, kcal: 116, protein_g: 9 } }) },
    ]);

    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    await registry.mountPack('curated', db, 100);

    // Word-boundary check: "Egg" and "Egg Salad" beat "Eggplant Parmesan"
    const eggRes = await registry.search('egg');
    expect(eggRes.database.map((c) => c.food.id)).toEqual(['egg-plain', 'egg-salad', 'eggplant']);
    expect(eggRes.database[0]?.matchClass).toBe(0);
    expect(eggRes.database[1]?.matchClass).toBe(2);
    expect(eggRes.database[2]?.matchClass).toBe(4);

    // Stemmed plural: "rotis" ranks "Roti" above "Rotisserie Ham"
    const rotiRes = await registry.search('rotis');
    expect(rotiRes.database[0]?.food.id).toBe('roti');

    // Naive stemmer does not mangle words ending in -us / -ss
    const hummusRes = await registry.search('hummus');
    expect(hummusRes.database[0]?.food.id).toBe('hummus');

    // Devanagari vowel sign preservation
    expect(normalizeSearchText('दाल')).toBe('दाल');
    const hindiRes = await registry.search('दाल');
    expect(hindiRes.database[0]?.food.id).toBe('dal-hi');
  });

  it('matches brand + item with apostrophes/compounds and ranks brand matches properly', async () => {
    const db = scope.open();
    await buildFixturePack(db, meta('restaurants'), [
      { food: food({ id: 'dom-marg', name: 'Margherita Pizza', brand: "Domino's India" }) },
      { food: food({ id: 'dom-farm', name: 'Farmhouse Pizza', brand: "Domino's India" }) },
      { food: food({ id: 'ph-marg', name: 'Margherita Pizza', brand: 'Pizza Hut India' }) },
      { food: food({ id: 'dominosteine', name: 'Dominosteine', brand: null }) },
      { food: food({ id: 'mcd-egg', name: 'McEgg Burger', brand: "McDonald's India" }) },
      { food: food({ id: 'mcd-chick', name: 'McChicken Burger', brand: "McDonald's India" }) },
      { food: food({ id: 'bk-veg', name: 'BK Veggie Burger', brand: 'Burger King India' }) },
      { food: food({ id: 'pav-bhaji', name: 'Pav Bhaji', brand: null }) },
      { food: food({ id: 'pav-vada', name: 'Vada Pav', brand: null }) },
      { food: food({ id: 'bhaji-mix', name: 'Mix Veg Bhaji', brand: null }) },
      // Extra rows so vocab counts >= 2 for compound/brand terms
      { food: food({ id: 'pav-2', name: 'Butter Pav', brand: null }) },
      { food: food({ id: 'pav-3', name: 'Masala Pav', brand: null }) },
      { food: food({ id: 'pav-4', name: 'Garlic Pav', brand: null }) },
      { food: food({ id: 'pav-5', name: 'Toasted Pav', brand: null }) },
      { food: food({ id: 'bhaji-2', name: 'Palak Bhaji', brand: null }) },
      { food: food({ id: 'bhaji-3', name: 'Aloo Bhaji', brand: null }) },
      { food: food({ id: 'bhaji-4', name: 'Methi Bhaji', brand: null }) },
      { food: food({ id: 'bhaji-5', name: 'Cabbage Bhaji', brand: null }) },
    ]);

    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    await registry.mountPack('restaurants', db, 100);

    const domRes = await registry.search('dominos pizza');
    expect(domRes.database.slice(0, 2).every((c) => c.food.brand === "Domino's India")).toBe(true);

    const mcdRes = await registry.search('mcdonalds burger');
    expect(mcdRes.database.slice(0, 2).every((c) => c.food.brand === "McDonald's India")).toBe(true);

    // Joined pair ("mc donalds burger")
    const mcSplitRes = await registry.search('mc donalds burger');
    expect(mcSplitRes.database[0]?.food.brand).toBe("McDonald's India");

    // Split compound ("pavbhaji" -> "pav" + "bhaji")
    const pavRes = await registry.search('pavbhaji');
    expect(pavRes.database[0]?.food.id).toBe('pav-bhaji');
  });

  it('handles typos and Hinglish phonetic variants cleanly without bogus gibberish hits', async () => {
    const db = scope.open();
    // Seed enough foods so common words have doc_count >= 2 (matching real packs)
    const rows = [
      { food: food({ id: 'cb-1', name: 'Chicken Biryani' }) },
      { food: food({ id: 'cb-2', name: 'Hyderabadi Chicken Biryani' }) },
      { food: food({ id: 'shrimp-b', name: 'Shrimp Biryani' }) },
      { food: food({ id: 'bc-1', name: 'Butter Chicken' }) },
      { food: food({ id: 'bc-2', name: 'White Butter Chicken' }) },
      { food: food({ id: 'buttermilk', name: 'Buttermilk' }) },
      { food: food({ id: 'be-1', name: 'Boiled Egg' }) },
      { food: food({ id: 'be-2', name: 'Boiled Egg Masala' }) },
      { food: food({ id: 'egg-curry', name: 'Egg Curry' }) },
      { food: food({ id: 'broc-1', name: 'Broccoli Salad' }) },
      { food: food({ id: 'broc-2', name: 'Steamed Broccoli' }) },
      { food: food({ id: 'broc-3', name: 'Roasted Broccoli' }) },
      { food: food({ id: 'broc-4', name: 'Garlic Broccoli' }) },
      { food: food({ id: 'broc-5', name: 'Broccoli Soup' }) },
      { food: food({ id: 'av-1', name: 'Avocado Toast' }) },
      { food: food({ id: 'av-2', name: 'Avocado Salad' }) },
      { food: food({ id: 'dm-1', name: 'Dal Makhani' }) },
      { food: food({ id: 'dm-2', name: 'Punjabi Dal Makhani' }) },
      { food: food({ id: 'chap-1', name: 'Chapati' }) },
      { food: food({ id: 'chap-2', name: 'Whole Wheat Chapati' }) },
      { food: food({ id: 'idli-1', name: 'Idli' }) },
      { food: food({ id: 'idli-2', name: 'Rava Idli' }) },
      { food: food({ id: 'pt-1', name: 'Paneer Tikka' }) },
      { food: food({ id: 'pt-2', name: 'Paneer Tikka Masala' }) },
      { food: food({ id: 'cs-1', name: 'Caesar Salad' }) },
      { food: food({ id: 'cs-2', name: 'Grilled Chicken Caesar Salad' }) },
    ];
    await buildFixturePack(db, meta('curated'), rows);

    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    await registry.mountPack('curated', db, 100);

    const chiken = await registry.search('chiken biryani');
    expect(chiken.database[0]?.food.id).toBe('cb-1');
    expect(chiken.database[0]?.editDistance).toBeGreaterThan(0);
    expect(chiken.database[0]?.matchTier).toBe(3); // Never masquerades as exact strongMatch!
    expect(chiken.correctedQuery).toBe('chicken biryani');

    expect((await registry.search('butter chiken')).database[0]?.food.id).toBe('bc-1');
    expect((await registry.search('boild egg')).database[0]?.food.id).toBe('be-1');
    expect((await registry.search('brocoli')).database[0]?.food.name).toMatch(/Broccoli/i);
    expect((await registry.search('brocol')).database[0]?.food.name).toMatch(/Broccoli/i); // prefix-aware typing
    expect((await registry.search('avacado')).database[0]?.food.name).toMatch(/Avocado/i);
    expect((await registry.search('dal makhni')).database[0]?.food.id).toBe('dm-1');
    expect((await registry.search('chapathi')).database[0]?.food.id).toBe('chap-1');
    expect((await registry.search('idly')).database[0]?.food.id).toBe('idli-1');
    expect((await registry.search('panner tikka')).database[0]?.food.id).toBe('pt-1');
    expect((await registry.search('ceasar salad')).database[0]?.food.id).toBe('cs-1');

    // Escape hatch disables typo correction
    expect((await registry.search('brocoli', { disableTypoCorrection: true })).database).toEqual([]);

    // Zero bogus hits on gibberish & short 3-char nonsense
    for (const junk of ['xyzzy', 'asdfgh', 'qwerty', 'zxvbnm', 'cxt', 'qqq']) {
      expect((await registry.search(junk)).database).toEqual([]);
    }
  });

  it('handles filler words, prep words, quantities, synonyms, category, and registry-level fallback cleanly', async () => {
    const packA = scope.open();
    await buildFixturePack(packA, meta('packA'), [
      { food: food({ id: 'chicken-rice', name: 'Chicken Rice', category: 'Main Dish' }) },
      { food: food({ id: 'mac-cheese', name: 'Mac & Cheese', category: 'Pasta' }) },
      { food: food({ id: 'dal-paratha', name: 'Dal Paratha', category: 'Flatbread' }) },
      { food: food({ id: 'rice-raw', name: 'Basmati Rice', prep_state: 'raw', category: 'Grains' }) },
      { food: food({ id: 'rice-cooked', name: 'Basmati Rice', prep_state: 'cooked', category: 'Grains' }) },
      { food: food({ id: 'paneer-1', name: 'Paneer', category: 'Dairy', nutrients: { ...food().nutrients, kcal: 265, protein_g: 18, carbs_g: 3, fat_g: 20 } }) },
      { food: food({ id: 'paneer-2', name: 'Paneer Bhurji', category: 'Dairy', nutrients: { ...food().nutrients, kcal: 290, protein_g: 16, carbs_g: 6, fat_g: 22 } }) },
      { food: food({ id: 'curd-1', name: 'Plain Curd', category: 'Dairy' }) },
      { food: food({ id: 'curd-2', name: 'Curd Rice', category: 'Rice' }) },
      { food: food({ id: 'gulab', name: 'Gulab Jamun', category: 'Indian Sweet & Dessert' }) },
    ]);

    const packB = scope.open();
    await buildFixturePack(packB, meta('packB'), [
      { food: food({ id: 'unrelated-chicken', name: 'Chicken Soup', category: 'Soup' }) },
    ]);

    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    await registry.mountPack('packA', packA, 10);
    await registry.mountPack('packB', packB, 20);

    // Fillers & Hinglish fillers
    expect((await registry.search('chicken with rice')).database[0]?.food.id).toBe('chicken-rice');
    expect((await registry.search('mac and cheese')).database[0]?.food.id).toBe('mac-cheese');
    expect((await registry.search('dal ka paratha')).database[0]?.food.id).toBe('dal-paratha');

    // Prep word ("raw basmati rice" matches even without "raw" in name, and prefers raw prep_state)
    const rawRice = await registry.search('raw basmati rice');
    expect(rawRice.database[0]?.food.id).toBe('rice-raw');
    expect(rawRice.database[0]?.prepStateMatch).toBe(true);

    // Quantities/units stripped as soft tokens
    expect((await registry.search('100g paneer')).database[0]?.food.id).toBe('paneer-1');

    // Curated synonyms ("dahi" -> "curd")
    expect((await registry.search('dahi')).database.some((c) => c.food.id === 'curd-1')).toBe(true);

    // Category search ("indian dessert")
    expect((await registry.search('indian dessert')).database[0]?.food.id).toBe('gulab');

    // Registry-level fallback: Pack A has exact AND match for "chicken rice"; Pack B must NOT flood with "Chicken Soup"
    const cr = await registry.search('chicken rice');
    expect(cr.database[0]?.food.id).toBe('chicken-rice');
  });

  it('supports structured nutrient-intent queries, personal history boost, duplicate demotion, and typo-tolerant Yours', async () => {
    const db = scope.open();
    await buildFixturePack(db, meta('curated'), [
      { food: food({ id: 'cs-1', name: 'Caesar Salad', nutrients: { ...food().nutrients, kcal: 320, protein_g: 10, carbs_g: 12, fat_g: 25, sugar_g: 2 } }) },
      { food: food({ id: 'cs-2', name: 'Caesar Salad', nutrients: { ...food().nutrients, kcal: 410, protein_g: 14, carbs_g: 16, fat_g: 32, sugar_g: 3 } }) },
      { food: food({ id: 'cs-3', name: 'Caesar Salad Dressing', nutrients: { ...food().nutrients, kcal: 150, protein_g: 1, carbs_g: 2, fat_g: 15, sugar_g: 1 } }) },
      { food: food({ id: 'chicken-breast', name: 'Grilled Chicken Breast', nutrients: { ...food().nutrients, kcal: 165, protein_g: 31, carbs_g: 0, fat_g: 3.6, sugar_g: 0 } }) },
      { food: food({ id: 'chicken-fry', name: 'Fried Chicken Wings', nutrients: { ...food().nutrients, kcal: 480, protein_g: 19, carbs_g: 18, fat_g: 36, sugar_g: 4 } }) },
      { food: food({ id: 'oats-1', name: 'Oats Upma', nutrients: { ...food().nutrients, kcal: 190, protein_g: 7, carbs_g: 32, fat_g: 4, fiber_g: 6, sugar_g: 1 } }) },
      { food: food({ id: 'oats-2', name: 'Oats Poha', nutrients: { ...food().nutrients, kcal: 195, protein_g: 7, carbs_g: 31, fat_g: 4, fiber_g: 6, sugar_g: 1 } }) },
    ]);

    const user = await scope.user();
    const lib = new LibraryRepo(user);
    await lib.upsertCustomFood(
      food({ id: 'my-chicken', name: 'Home Chicken Curry', provenance_kind: 'user', source_pack_id: null, source_id: null, source_version: null }),
    );
    // Log "Oats Poha" repeatedly so history boost lifts it above equal-tier peer "Oats Upma"
    const pohaKey = foodKey(food({ id: 'oats-2', source_id: 'oats-2', source_pack_id: 'curated' }));
    for (let i = 0; i < 6; i++) {
      await lib.recordLearnedPortion(pohaKey, { amount: 100, unit: 'g' });
    }

    const registry = new FoodSourceRegistry(user);
    await registry.mountPack('curated', db, 100);

    // Duplicate demotion: 2nd "Caesar Salad" demoted below "Caesar Salad Dressing" (not hidden!)
    const cs = await registry.search('caesar salad');
    expect(cs.database.map((c) => c.food.id)).toEqual(['cs-1', 'cs-3', 'cs-2']);
    expect(cs.database[2]?.isDuplicateName).toBe(true);

    // Nutrient intent queries
    expect(parseNutrientIntentQuery('high protein')?.minProteinG).toBe(15);
    const hp = await registry.search('high protein');
    expect(hp.database[0]?.food.id).toBe('chicken-breast');

    const under200 = await registry.search('chicken under 200 kcal');
    expect(under200.database.map((c) => c.food.id)).toEqual(['chicken-breast']);

    // History boost lifts Oats Poha above Oats Upma within same matchClass
    const oats = await registry.search('oats');
    expect(oats.database[0]?.food.id).toBe('oats-2');

    // UserLibraryAdapter ("Yours") handles typos too
    const yoursTypo = await registry.search('chiken curry');
    expect(yoursTypo.yours[0]?.food.id).toBe('my-chicken');
    expect(yoursTypo.yours[0]?.editDistance).toBe(1);

    // Fast popularity-ordered sample foods (zero FTS)
    const samples = await registry.listSampleFoods(3);
    expect(samples).toHaveLength(3);
  });

  it('passes Round 1 review regression checks (windowing, exact pins, compounds, transitivity, intent grammar, strongMatch peers, fallback precision, round-robin sampling)', async () => {
    const pack1 = scope.open();
    const pack1Rows = [
      // 320 high-kcal chicken rows + 20 low-kcal chicken rows
      ...Array.from({ length: 320 }, (_, i) => ({
        food: food({
          id: `hi-chick-${i}`,
          name: `Chicken Curry ${i}`,
          nutrients: { ...food().nutrients, kcal: 400 + (i % 50), protein_g: 20 },
        }),
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        food: food({
          id: `lo-chick-${i}`,
          name: `Lean Chicken Bite ${i}`,
          nutrients: { ...food().nutrients, kcal: 150 + i, protein_g: 25 },
        }),
      })),
      // 320 Aardvark rows before exact "Aa"
      ...Array.from({ length: 320 }, (_, i) => ({
        food: food({ id: `aard-${i}`, name: `Aardvark Stew ${i}` }),
      })),
      { food: food({ id: 'exact-aa', name: 'Aa' }) },
      // Compound non-destructive rewrite: "Base Land" vs 2 "Baseland"
      { food: food({ id: 'base-land', name: 'Base Land' }) },
      { food: food({ id: 'baseland-1', name: 'Baseland Mix' }) },
      { food: food({ id: 'baseland-2', name: 'Baseland Crisp' }) },
      // Two exact "Water" rows with different calories + 8 prefixes
      { food: food({ id: 'water-1', name: 'Water', nutrients: { ...food().nutrients, kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0 } }) },
      { food: food({ id: 'water-2', name: 'Water', nutrients: { ...food().nutrients, kcal: 5, protein_g: 0, carbs_g: 0, fat_g: 0 } }) },
      ...Array.from({ length: 8 }, (_, i) => ({
        food: food({ id: `water-p-${i}`, name: `Water Melon ${i}` }),
      })),
      // Text + nutrient ordering before truncation
      { food: food({ id: 'chowder-15', name: 'Clam Chowder A', nutrients: { ...food().nutrients, kcal: 200, protein_g: 15 } }) },
      { food: food({ id: 'chowder-16', name: 'Clam Chowder B', nutrients: { ...food().nutrients, kcal: 200, protein_g: 16 } }) },
      { food: food({ id: 'chowder-80', name: 'Clam Chowder C', nutrients: { ...food().nutrients, kcal: 200, protein_g: 80 } }) },
      // Raw rice vs cooked Rice (class-1 stem bug check)
      { food: food({ id: 'rice-cooked', name: 'Rice', prep_state: 'cooked' }) },
      { food: food({ id: 'basmati-raw', name: 'Basmati Rice', prep_state: 'raw' }) },
      // Active prefix ("pizz") + typo with intent ("brocoli under 250 kcal")
      ...Array.from({ length: 22 }, (_, i) => ({
        food: food({ id: `pizza-${i}`, name: `Pizza Slice ${i}` }),
      })),
      { food: food({ id: 'broc-lo-1', name: 'Broccoli Florets', nutrients: { ...food().nutrients, kcal: 55, protein_g: 4 } }) },
      { food: food({ id: 'broc-lo-2', name: 'Broccoli Soup', nutrients: { ...food().nutrients, kcal: 120, protein_g: 5 } }) },
      // Devanagari script check
      { food: food({ id: 'hi-dal', name: 'दाल' }) },
      { food: food({ id: 'hi-dahi', name: 'दही' }) },
      // Calorie kJ vs kcal isolation
      { food: food({ id: 'kcal-1', name: 'Tiny Mint', nutrients: { ...food().nutrients, kcal: 1.2 } }) },
      { food: food({ id: 'kcal-5', name: 'Five Cal Broth', nutrients: { ...food().nutrients, kcal: 5 } }) },
      // Single-word paneer row to ensure 5-word unrelated query does NOT return single-word junk
      { food: food({ id: 'paneer-only', name: 'Fresh Paneer' }) },
    ];
    await buildFixturePack(pack1, meta('pack1'), pack1Rows);

    const user = await scope.user();
    await new LibraryRepo(user).upsertCustomFood(
      food({ id: 'apple-soup', name: 'Apple Soup', provenance_kind: 'user', source_pack_id: null, source_id: null, source_version: null }),
    );
    const registry = new FoodSourceRegistry(user);
    await registry.mountPack('pack1', pack1, 100);

    // 1. Nutrient predicates run BEFORE window -> returns 10 rows + hasMoreDatabase=true
    const under250 = await registry.search('chicken under 250 kcal', { limit: 10 });
    expect(under250.database).toHaveLength(10);
    expect(under250.hasMoreDatabase).toBe(true);
    expect(under250.database.every((c) => c.food.nutrients.kcal <= 250)).toBe(true);

    // 2. Exact "Aa" pinned even behind 320 Aardvark rows
    const aa = await registry.search('aa', { limit: 10 });
    expect(aa.database[0]?.food.id).toBe('exact-aa');

    // 3. Compound non-destructive rewrite: "Base Land" stays #1
    expect((await registry.search('Base Land')).database[0]?.food.id).toBe('base-land');
    expect((await registry.search('Base Land', { disableTypoCorrection: true })).database[0]?.food.id).toBe('base-land');

    // 4. Water peer flag preserved even when 2nd Water is demoted past 8 prefixes
    const water = await registry.search('Water', { limit: 6 });
    expect(water.database[0]?.food.id).toBe('water-1');
    expect(water.database[0]?.hasSameNamePeer).toBe(true);

    // 5. "raw rice" does NOT give cooked "Rice" class 1 (raw Basmati Rice wins!)
    const rawRice = await registry.search('raw rice');
    expect(rawRice.database[0]?.food.id).toBe('basmati-raw');

    // 6. Text + nutrient sorts BEFORE per-source truncation -> 80g chowder wins at limit 1
    const chowder = await registry.search('high protein chowder', { limit: 1 });
    expect(chowder.database[0]?.food.id).toBe('chowder-80');

    // 7. Intent grammar edge cases
    expect(parseNutrientIntentQuery('chicken <200 kcal')?.maxServingKcal).toBe(200);
    expect(parseNutrientIntentQuery('chicken under 1,000 kcal')?.maxServingKcal).toBe(1000);
    expect(parseNutrientIntentQuery('chicken under 200 grams')).toBeNull();

    // 8. correctedQuery preserves intent clause & active strong prefix ("pizz") doesn't trigger correction
    const brocIntent = await registry.search('brocoli under 250 kcal', { limit: 5 });
    expect(brocIntent.database[0]?.food.name).toMatch(/Broccoli/i);
    expect(brocIntent.correctedQuery).toBe('broccoli under 250 kcal');
    const pizz = await registry.search('pizz', { limit: 5 });
    expect(pizz.correctedQuery).toBeUndefined();

    // 9. Yours 1-char "a" finds "Apple Soup"; strict Devanagari "दा" does NOT leak "दही"
    expect((await registry.search('a')).yours.some((c) => c.food.id === 'apple-soup')).toBe(true);
    const devanagari = await registry.search('दा');
    expect(devanagari.database.some((c) => c.food.id === 'hi-dahi')).toBe(false);

    // 10. 5-word unrelated query does NOT flood with single-word junk
    expect((await registry.search('bank account paneer passport milk')).database).toEqual([]);

    // 11. Energy-unit isolation (kJ then kcal does not leak order)
    const kj1 = await registry.search('5', { limit: 1, energyUnit: 'kJ' });
    expect(kj1.database[0]?.food.id).toBe('kcal-1');
    const kcal2 = await registry.search('5', { limit: 2, energyUnit: 'kcal' });
    expect(kcal2.database[0]?.food.id).toBe('kcal-5');

    // 12. Fair round-robin sampling includes every enabled pack
    for (let p = 2; p <= 5; p++) {
      const extra = scope.open();
      await buildFixturePack(extra, meta(`pack${p}`), [
        { food: food({ id: `p${p}-dish`, name: `Pack ${p} Meal`, nutrients: { ...food().nutrients, kcal: 250 } }) },
      ]);
      await registry.mountPack(`pack${p}`, extra, p * 100);
    }
    const sampled = await registry.listSampleFoods(10, { mealOnly: true });
    const sampledPacks = new Set(sampled.map((f) => f.source_pack_id));
    expect(sampledPacks.has('pack1')).toBe(true);
    expect(sampledPacks.has('pack5')).toBe(true);
  });

  it('passes Round 2 review regression checks (intent text relevance, duplicate Show More stability, strict coverage, exclusive <, Bowl Go, Yours correctedQuery)', async () => {
    const db = scope.open();
    const rows = [
      // 320 high-protein "Soup With Chicken" + exact "Chicken Breast" (lower protein than 320 soups)
      ...Array.from({ length: 320 }, (_, i) => ({
        food: food({
          id: `soup-chick-${i}`,
          name: `Soup With Chicken Style ${i}`,
          nutrients: { ...food().nutrients, kcal: 300, protein_g: 40 + (i % 10) },
        }),
      })),
      { food: food({ id: 'chicken-breast', name: 'Chicken Breast', nutrients: { ...food().nutrients, kcal: 165, protein_g: 31 } }) },
      // 60 exact "Chicken" variants + "Chicken Breast Wrap" -> Show More stability
      ...Array.from({ length: 60 }, (_, i) => ({
        food: food({ id: `dup-chick-${i}`, name: 'Chicken', nutrients: { ...food().nutrients, kcal: 150 + i, protein_g: 25 } }),
      })),
      // Brand+Name reversed order: "Bowl" with brand "Go"
      { food: food({ id: 'go-bowl', name: 'Bowl', brand: 'Go' }) },
      // Exclusive "<100 kcal" vs exact 100 kcal
      { food: food({ id: 'kcal-99', name: 'Light Snack 99', nutrients: { ...food().nutrients, kcal: 99 } }) },
      { food: food({ id: 'kcal-100', name: 'Exact Snack 100', nutrients: { ...food().nutrients, kcal: 100 } }) },
      // Devanagari multi-word strict coverage check
      { food: food({ id: 'hi-wrong', name: 'दील चीवल आलु Soup' }) },
    ];
    await buildFixturePack(db, meta('r2'), rows);

    const user = await scope.user();
    await new LibraryRepo(user).upsertCustomFood(
      food({ id: 'my-broc', name: 'Broccoli', provenance_kind: 'user', source_pack_id: null, source_id: null, source_version: null }),
    );
    const registry = new FoodSourceRegistry(user);
    await registry.mountPack('r2', db, 100);

    // 1. "high protein chicken" surfaces exact/prefix "Chicken" & "Chicken Breast" even at limit 6
    const hpChick = await registry.search('high protein chicken', { limit: 6 });
    expect(hpChick.database.some((c) => c.food.id === 'chicken-breast')).toBe(true);

    // 2. Show More with 60 exact "Chicken" duplicates keeps "Chicken Breast" in place across limits 50 and 100
    const chick50 = await registry.search('chicken', { limit: 50 });
    const chick100 = await registry.search('chicken', { limit: 100 });
    expect(chick50.database[0]?.food.name).toBe('Chicken');
    expect(chick50.database[1]?.food.id).toBe('chicken-breast');
    expect(chick100.database.slice(0, 5).map((c) => c.food.id)).toEqual(chick50.database.slice(0, 5).map((c) => c.food.id));

    // 3. Reversed "Bowl Go" finds "Bowl" (brand "Go") and short-prefix "go" finds brand "Go"
    expect((await registry.search('Bowl Go')).database[0]?.food.id).toBe('go-bowl');
    expect((await registry.search('go')).database.some((c) => c.food.id === 'go-bowl')).toBe(true);

    // 4. Exclusive "<100 kcal", multiple spaces "under 200  grams", trailing punctuation "high protein,"
    const lt100 = await registry.search('<100 kcal', { limit: 10 });
    expect(lt100.database.some((c) => c.food.id === 'kcal-99')).toBe(true);
    expect(lt100.database.some((c) => c.food.id === 'kcal-100')).toBe(false);
    expect(parseNutrientIntentQuery('under 200  grams')).toBeNull();
    expect(parseNutrientIntentQuery('high protein,')?.residualQuery).toBe('');

    // 5. Strict Devanagari multi-word query does not match on "soup" alone
    expect((await registry.search('दाल चावल आलू soup')).database).toEqual([]);

    // 6. Yours fuzzy hit sets correctedQuery even when database had no hit
    const brocYours = await registry.search('brocoli', { limit: 5 });
    expect(brocYours.yours[0]?.food.id).toBe('my-broc');
    expect(brocYours.correctedQuery).toBe('Broccoli');
  });

  it('delivers fast, high-quality, error-tolerant search on real compiled v2 production packs when present', async () => {
    const paths = [
      { id: 'india-curated', path: 'assets/packs/india-curated.octpack.sqlite', priority: 100 },
      { id: 'indian-restaurants', path: 'assets/packs/indian-restaurants.octpack.sqlite', priority: 200 },
      { id: 'world-dishes', path: 'assets/packs/world-dishes.octpack.sqlite', priority: 300 },
    ];
    if (!paths.every((p) => existsSync(p.path))) return;

    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    for (const p of paths) {
      await registry.mountPack(p.id, scope.open(p.path, true), p.priority);
    }

    // Warm lazy merged vocab load
    const tv0 = performance.now();
    await registry.search('warmup', { limit: 5 });
    const vocabWarmMs = performance.now() - tv0;

    const bench = async (q: string) => {
      const t0 = performance.now();
      const res = await registry.search(q, { limit: 5 });
      return { q, ms: performance.now() - t0, res };
    };

    const runs = [
      await bench('c'),
      await bench('ch'),
      await bench('chi'),
      await bench('chicken'),
      await bench('chicken biryani'),
      await bench('chiken biryani'),
      await bench('butter chiken'),
      await bench('panner tikka'),
      await bench('mcdonalds burger'),
      await bench('dominos pizza'),
      await bench('paneer butter masala'),
      await bench('egg'),
      await bench('boiled egg'),
      await bench('boild egg'),
      await bench('avacado'),
      await bench('brocoli'),
      await bench('brocol'),
      await bench('dal makhni'),
      await bench('chapathi'),
      await bench('idly'),
      await bench('rotis'),
      await bench('caesar salad'),
      await bench('ceasar salad'),
      await bench('dahi'),
      await bench('kidney bean curry'),
      await bench('high protein'),
      await bench('chicken under 250 kcal'),
      await bench('250 kcal'),
      await bench('xyzzy'),
      await bench('asdfgh'),
    ];

    const byQ = new Map(runs.map((r) => [r.q, r]));

    // Quality assertions across 136k real foods
    expect(byQ.get('chicken biryani')!.res.database[0]?.food.name).toMatch(/^Chicken Biryani$/i);
    expect(byQ.get('chiken biryani')!.res.database[0]?.food.name).toMatch(/Chicken Biryani/i);
    expect(byQ.get('butter chiken')!.res.database[0]?.food.name).toMatch(/Butter Chicken/i);
    expect(byQ.get('panner tikka')!.res.database[0]?.food.name).toMatch(/Paneer Tikka/i);
    expect(byQ.get('mcdonalds burger')!.res.database[0]?.food.brand).toMatch(/McDonald/i);
    expect(byQ.get('dominos pizza')!.res.database.some((c) => /Domino/i.test(c.food.brand ?? ''))).toBe(true);
    expect(byQ.get('boild egg')!.res.database[0]?.food.name).toMatch(/Boiled Egg/i);
    expect(byQ.get('brocoli')!.res.database[0]?.food.name).toMatch(/Broccoli/i);
    expect(byQ.get('brocol')!.res.database[0]?.food.name).toMatch(/Broccoli/i);
    expect(byQ.get('avacado')!.res.database[0]?.food.name).toMatch(/Avocado/i);
    expect(byQ.get('dal makhni')!.res.database.some((c) => /Dal Makhani/i.test(c.food.name))).toBe(true);
    expect(byQ.get('ceasar salad')!.res.database.some((c) => /Caesar Salad/i.test(c.food.name))).toBe(true);
    expect(byQ.get('kidney bean curry')!.res.database.some((c) => /Rajma/i.test(c.food.name))).toBe(true);
    expect(byQ.get('high protein')!.res.database[0]!.food.nutrients.protein_g).toBeGreaterThanOrEqual(15);
    expect(byQ.get('chicken under 250 kcal')!.res.database.length).toBeGreaterThan(0);

    // Anti-bogus assertions
    expect(byQ.get('xyzzy')!.res.database).toEqual([]);
    expect(byQ.get('asdfgh')!.res.database).toEqual([]);

    // Sanity check vocab warmup + query latency (generous budget for 37 parallel Vitest workers)
    expect(vocabWarmMs).toBeLessThan(1500);
    for (const run of runs) {
      expect(run.ms).toBeLessThan(500);
    }

    if (process.env.PRINT_SEARCH_BENCH === '1') {
      console.log(`Vocab warm: ${vocabWarmMs.toFixed(1)}ms`);
      for (const r of runs) {
        const top = r.res.database.slice(0, 3).map((c) => `${c.food.name}${c.food.brand ? ` (${c.food.brand})` : ''}`).join(' | ');
        console.log(`${r.q.padEnd(24)} ${r.ms.toFixed(1).padStart(6)}ms -> ${top || '(0 results)'}`);
      }
    }

    await registry.close();
  }, 30000);

  it('ranks exact and distinctive multi-pack matches first across pack order, names, aliases, misspellings, missing items, and serving queries (issue #33)', async () => {
    const buildTwoPacks = async (genericPriority: number, specialtyPriority: number) => {
      const genericDb = scope.open();
      await buildFixturePack(genericDb, meta('generic-pack'), [
        ...Array.from({ length: 20 }, (_, i) => ({
          food: food({
            id: `gen-burrito-${i}`,
            name: i === 0 ? 'Burrito' : i === 1 ? 'Bean Burrito' : i === 2 ? 'Chicken Burrito' : i === 3 ? 'Beef Burrito' : `Loaded Burrito Style ${i}`,
            category: 'Mexican',
            nutrients: { ...food().nutrients, kcal: 320 + i },
          }),
        })),
        ...Array.from({ length: 15 }, (_, i) => ({
          food: food({
            id: `gen-milk-${i}`,
            name: i === 0 ? 'Dairy Milk' : i === 1 ? 'Whole Milk' : i === 2 ? 'Milk Chocolate' : `Dairy Milk Drink ${i}`,
            category: 'Dairy',
            nutrients: { ...food().nutrients, kcal: 150 + i },
          }),
        })),
        {
          food: food({
            id: 'cadbury-family-pack',
            name: 'Dairy Milk Roast Almond Chocolate Bar Family Pack',
            brand: 'Cadbury',
            basis: 'per_100g',
            serving_g: 50,
            category: 'Confectionery',
            nutrients: { ...food().nutrients, kcal: 540 },
          }),
        },
        {
          food: food({
            id: 'generic-wrap',
            name: 'Spicy Burrito Wrap',
            category: 'Mexican',
            nutrients: { ...food().nutrients, kcal: 380 },
          }),
        },
        {
          food: food({
            id: 'scattered-cal-burrito',
            name: 'California Grilled Spicy Chicken Bean Burrito',
            category: 'Mexican',
            nutrients: { ...food().nutrients, kcal: 610 },
          }),
        },
        {
          food: food({
            id: 'unrelated-apple',
            name: 'Honeycrisp Apple',
            category: 'Fruit',
            nutrients: { ...food().nutrients, kcal: 52 },
          }),
        },
      ]);

      const specialtyDb = scope.open();
      await buildFixturePack(specialtyDb, meta('specialty-pack'), [
        {
          food: food({
            id: 'cal-burrito-exact',
            name: 'California Burrito',
            category: 'Mexican',
            nutrients: { ...food().nutrients, kcal: 680 },
          }),
        },
        {
          food: food({
            id: 'grilled-cal-burrito',
            name: 'Grilled California Burrito',
            category: 'Mexican',
            nutrients: { ...food().nutrients, kcal: 640 },
          }),
        },
        {
          food: food({
            id: 'cal-alias-dish',
            name: 'West Coast Taco Plate',
            category: 'Mexican',
            nutrients: { ...food().nutrients, kcal: 510 },
          }),
          aliases: ['california street plate'],
        },
        {
          food: food({
            id: 'cadbury-name-only',
            name: 'Cadbury Dairy Milk',
            brand: null,
            basis: 'per_100g',
            serving_g: 45,
            nutrients: { ...food().nutrients, kcal: 534, protein_g: 7.3, carbs_g: 59, fat_g: 30 },
          }),
        },
        {
          food: food({
            id: 'cadbury-brand-name',
            name: 'Dairy Milk',
            brand: 'Cadbury',
            basis: 'per_100g',
            serving_g: 45,
            nutrients: { ...food().nutrients, kcal: 530, protein_g: 7.5, carbs_g: 58, fat_g: 30 },
          }),
        },
        {
          food: food({
            id: 'cadbury-silk',
            name: 'Dairy Milk Silk',
            brand: 'Cadbury',
            basis: 'per_100g',
            serving_g: 60,
            nutrients: { ...food().nutrients, kcal: 545 },
          }),
        },
        {
          food: food({
            id: 'cadbury-alias-only',
            name: 'Smooth Milk Chocolate Bar',
            brand: null,
            category: 'Confectionery',
            nutrients: { ...food().nutrients, kcal: 525 },
          }),
          aliases: ['cadbury classic bar'],
        },
      ]);

      const user = await scope.user();
      const registry = new FoodSourceRegistry(user);
      await registry.mountPack('generic-pack', genericDb, genericPriority);
      await registry.mountPack('specialty-pack', specialtyDb, specialtyPriority);
      return registry;
    };

    // 1. Exact "California burrito" ranks #1 regardless of case or pack priority order,
    //    and contiguous phrase ("Grilled California Burrito") beats scattered words across packs.
    for (const [genericPrio, specialtyPrio] of [[10, 200], [200, 10]] as const) {
      const registry = await buildTwoPacks(genericPrio, specialtyPrio);
      for (const q of ['California burrito', 'california burrito', 'CALIFORNIA BURRITO']) {
        const res = await registry.search(q, { limit: 10 });
        expect(res.database[0]?.food.id).toBe('cal-burrito-exact');
        expect(res.database[0]?.matchClass).toBe(0);
        expect(res.database[0]?.matchTier).toBe(0);
        expect(res.database[1]?.food.id).toBe('grilled-cal-burrito');
      }
      await registry.close();
    }

    // 2. Partial matches weight distinctive terms & aliases higher than common words across packs.
    const partialPackA = scope.open();
    await buildFixturePack(partialPackA, meta('partial-a'), [
      ...Array.from({ length: 12 }, (_, i) => ({
        food: food({ id: `p-burrito-${i}`, name: i === 0 ? 'Burrito' : `Common Burrito ${i}` }),
      })),
    ]);
    const partialPackB = scope.open();
    await buildFixturePack(partialPackB, meta('partial-b'), [
      {
        food: food({ id: 'west-coast-alias', name: 'West Coast Plate' }),
        aliases: ['california street bowl'],
      },
      {
        food: food({ id: 'cal-salad', name: 'California Salad' }),
      },
    ]);
    const partialRegistry = new FoodSourceRegistry(await scope.user());
    await partialRegistry.mountPack('partial-a', partialPackA, 10);
    await partialRegistry.mountPack('partial-b', partialPackB, 200);

    const partialRes = await partialRegistry.search('California burrito', { limit: 10 });
    expect(partialRes.database[0]?.food.id).toBe('cal-salad');
    expect(partialRes.database[1]?.food.id).toBe('west-coast-alias');
    expect(partialRes.database[1]?.matchedAlias).toBe('california street bowl');
    // Partial alternatives must NOT present as exact matches.
    expect(partialRes.database.every((c) => c.matchClass === 8 && c.matchTier === 3)).toBe(true);
    await partialRegistry.close();

    // 3. Cadbury Dairy Milk (name-only + brand-plus-name), misspelling, missing item, plain "burrito", and "30 g Cadbury Dairy Milk".
    const registry = await buildTwoPacks(10, 200);

    const cdm = await registry.search('Cadbury Dairy Milk', { limit: 10 });
    expect(cdm.database.slice(0, 2).map((c) => c.food.id).sort()).toEqual(['cadbury-brand-name', 'cadbury-name-only']);
    expect(cdm.database[0]?.matchClass).toBe(0);
    expect(cdm.database[1]?.matchClass).toBe(0);
    expect(cdm.database[2]?.food.id).toBe('cadbury-silk');
    expect(cdm.database[2]?.matchClass).toBe(2);

    // Misspelling: exact intended foods beat longer family-pack variant across packs, without masquerading as exact match.
    const typo = await registry.search('Cadbury Dairy Mlik', { limit: 10 });
    expect(typo.database.slice(0, 2).map((c) => c.food.id).sort()).toEqual(['cadbury-brand-name', 'cadbury-name-only']);
    expect(typo.database[0]?.editDistance).toBeGreaterThan(0);
    expect(typo.database[0]?.matchTier).toBe(3);
    expect(typo.correctedQuery).toBe('cadbury dairy milk');

    // Missing item: keeps relevant alternatives (including alias hit) as non-exact matches; total gibberish stays empty.
    const missingPartial = await registry.search('Cadbury truffle', { limit: 10 });
    expect(missingPartial.database.length).toBeGreaterThan(0);
    expect(missingPartial.database.every((c) => c.matchClass === 8 && c.matchTier === 3)).toBe(true);
    expect(missingPartial.database.slice(0, 3).map((c) => c.food.id)).toContain('cadbury-alias-only');
    expect((await registry.search('Zorbian Quasar Roll')).database).toEqual([]);

    // Plain "burrito": exact Burrito ranks first; other burritos stay relevant non-exact matches.
    const plainBurrito = await registry.search('burrito', { limit: 10 });
    expect(plainBurrito.database[0]?.food.id).toBe('gen-burrito-0');
    expect(plainBurrito.database[0]?.matchClass).toBe(0);
    expect(plainBurrito.database[1]?.matchClass).toBe(3);
    expect(plainBurrito.database[1]?.matchTier).toBe(2);

    // "30 g Cadbury Dairy Milk": ranks exact Cadbury Dairy Milk first and returns 30 g serving scaled to 160.2 kcal.
    const serving30g = await registry.search('30 g Cadbury Dairy Milk', { limit: 10 });
    expect(serving30g.requestedQuantity).toEqual({ amount: 30, unit: 'g' });
    expect(serving30g.database.slice(0, 2).map((c) => c.food.id).sort()).toEqual(['cadbury-brand-name', 'cadbury-name-only']);
    expect(serving30g.database[0]?.matchClass).toBe(0);
    const nameOnlyHit = serving30g.database.find((c) => c.food.id === 'cadbury-name-only')!;
    const resolved30g = resolveRequestedPortionForFood(nameOnlyHit.food, serving30g.requestedQuantity);
    expect(resolved30g).toEqual({ amount: 30, unit: 'g' });
    expect(calculateNutrition(nameOnlyHit.food, resolved30g!).kcal).toBeCloseTo(160.2, 4);

    // Unsupported package size ("1 pack Cadbury Dairy Milk"): finds the food, does not invent a pack size.
    const packQuery = await registry.search('1 pack Cadbury Dairy Milk', { limit: 10 });
    expect(packQuery.requestedQuantity).toEqual({ amount: 1, unit: 'pack' });
    expect(packQuery.database[0]?.matchClass).toBe(0);
    expect(resolveRequestedPortionForFood(nameOnlyHit.food, packQuery.requestedQuantity)).toBeNull();

    await registry.close();
  });

  it('passes Round 1 PR #36 review regressions (H2 calorie ceiling on requested portion, H3 alias/Unicode DF, H4 literal exact names, M1 history Show More stability, M2 multiword reversed exact pin & window, L1 user-only typo with quantity)', async () => {
    // H2: Calorie ceilings filter & order using the requested serving, not default serving_kcal.
    const h2Pack = scope.open();
    await buildFixturePack(h2Pack, meta('h2-pack'), [
      {
        food: food({
          id: 'cdm-small-default',
          name: 'Dairy Milk',
          brand: 'Cadbury',
          basis: 'per_100g',
          serving_g: 12, // 12g -> 63.6 kcal (< 100), BUT 30g -> 159 kcal (>= 100)!
          nutrients: { ...food().nutrients, kcal: 530 },
        }),
      },
      {
        food: food({
          id: 'cdm-light-big-default',
          name: 'Dairy Milk Light',
          brand: 'Cadbury',
          basis: 'per_100g',
          serving_g: 100, // 100g -> 240 kcal (>= 100), BUT 30g -> 72 kcal (< 100)!
          nutrients: { ...food().nutrients, kcal: 240 },
        }),
      },
    ]);
    const h2User = await scope.user();
    await new LibraryRepo(h2User).upsertCustomFood(
      food({
        id: 'user-cdm-heavy',
        name: 'Cadbury Dairy Milk Homemade',
        basis: 'per_100g',
        serving_g: 10, // 10g -> 50 kcal, 30g -> 150 kcal (>= 100)
        nutrients: { ...food().nutrients, kcal: 500 },
        provenance_kind: 'user',
        source_pack_id: null,
        source_id: null,
        source_version: null,
      }),
    );
    await new LibraryRepo(h2User).upsertCustomFood(
      food({
        id: 'user-cdm-light',
        name: 'Cadbury Dairy Milk Low Cal',
        basis: 'per_100g',
        serving_g: 100, // 100g -> 200 kcal, 30g -> 60 kcal (< 100)
        nutrients: { ...food().nutrients, kcal: 200 },
        provenance_kind: 'user',
        source_pack_id: null,
        source_id: null,
        source_version: null,
      }),
    );
    const h2Registry = new FoodSourceRegistry(h2User);
    await h2Registry.mountPack('h2-pack', h2Pack, 100);
    const h2Res = await h2Registry.search('30 g Cadbury Dairy Milk under 100 kcal', { limit: 10 });
    expect(h2Res.requestedQuantity).toEqual({ amount: 30, unit: 'g' });
    expect(h2Res.database.map((c) => c.food.id)).toEqual(['cdm-light-big-default']);
    expect(h2Res.yours.map((c) => c.food.id)).toEqual(['user-cdm-light']);
    await h2Registry.close();

    // H3: Common alias-only words do NOT outrank distinctive words across packs.
    const h3AliasPack = scope.open();
    await buildFixturePack(
      h3AliasPack,
      meta('h3-aliases'),
      Array.from({ length: 30 }, (_, i) => ({
        food: food({ id: `wrap-${i}`, name: `Grilled Wrap ${i}` }),
        aliases: ['burrito'],
      })),
    );
    const h3CalPack = scope.open();
    await buildFixturePack(h3CalPack, meta('h3-cal'), [
      { food: food({ id: 'cal-salad', name: 'California Salad' }) },
    ]);
    const h3Registry = new FoodSourceRegistry(await scope.user());
    await h3Registry.mountPack('h3-aliases', h3AliasPack, 10);
    await h3Registry.mountPack('h3-cal', h3CalPack, 200);
    const h3Res = await h3Registry.search('California burrito', { limit: 10 });
    expect(h3Res.database[0]?.food.id).toBe('cal-salad');
    await h3Registry.close();

    // H4: Literal exact food names with quantities ("250 ml Coke", "Coke 250 ml", "100g Bar") beat generic stripped names.
    const h4Pack = scope.open();
    await buildFixturePack(h4Pack, meta('h4-pack'), [
      { food: food({ id: 'coke-generic', name: 'Coke', basis: 'per_100ml', serving_ml: 250 }) },
      { food: food({ id: 'coke-250-lead', name: '250 ml Coke', basis: 'per_100ml', serving_ml: 250 }) },
      { food: food({ id: 'coke-250-trail', name: 'Coke 250 ml', basis: 'per_100ml', serving_ml: 250 }) },
      { food: food({ id: 'bar-generic', name: 'Bar', basis: 'per_100g', serving_g: 50 }) },
      { food: food({ id: 'bar-100g', name: '100g Bar', basis: 'per_100g', serving_g: 100 }) },
    ]);
    const h4Registry = new FoodSourceRegistry(await scope.user());
    await h4Registry.mountPack('h4-pack', h4Pack, 100);
    expect((await h4Registry.search('250 ml Coke')).database[0]?.food.id).toBe('coke-250-lead');
    expect((await h4Registry.search('Coke 250 ml')).database[0]?.food.id).toBe('coke-250-trail');
    expect((await h4Registry.search('100g Bar')).database[0]?.food.id).toBe('bar-100g');
    await h4Registry.close();

    // M1: Logged history boost applies BEFORE per-pack truncation so Show More keeps exact prefix stability.
    const m1Pack = scope.open();
    await buildFixturePack(
      m1Pack,
      meta('m1-pack'),
      Array.from({ length: 100 }, (_, i) => ({
        food: food({ id: `burrito-${String(i).padStart(3, '0')}`, name: `Burrito Style ${String(i).padStart(3, '0')}` }),
      })),
    );
    const m1User = await scope.user();
    const m1Lib = new LibraryRepo(m1User);
    for (let i = 0; i < 8; i++) {
      await m1Lib.recordLearnedPortion('m1-pack:burrito-052', { amount: 100, unit: 'g' });
    }
    const m1Registry = new FoodSourceRegistry(m1User);
    await m1Registry.mountPack('m1-pack', m1Pack, 100);
    const lim50 = await m1Registry.search('burrito', { limit: 50 });
    const lim100 = await m1Registry.search('burrito', { limit: 100 });
    expect(lim50.database[0]?.food.id).toBe('burrito-052');
    expect(lim100.database.slice(0, 50).map((c) => c.food.id)).toEqual(lim50.database.map((c) => c.food.id));
    await m1Registry.close();

    // M2: Multiword reversed brand+name ("Dairy Milk Cadbury") is pinned independently of FTS window,
    //     and progressive limits up to 150 preserve prefix stability across 305 filler rows.
    const m2Pack = scope.open();
    await buildFixturePack(m2Pack, meta('m2-pack'), [
      ...Array.from({ length: 305 }, (_, i) => ({
        food: food({ id: `cdm-fill-${i}`, name: `Dairy Milk Cadbury Mix ${i}` }),
      })),
      {
        food: food({ id: 'cdm-exact-reversed', name: 'Dairy Milk', brand: 'Cadbury' }),
        aliases: ['extra long chocolate confectionery descriptive alias text'],
      },
      ...Array.from({ length: 305 }, (_, i) => ({
        food: food({ id: `b-fill-${i}`, name: `Burrito Burrito ${i}` }),
      })),
      { food: food({ id: 'b-special', name: 'Burrito Special' }) },
    ]);
    const m2Registry = new FoodSourceRegistry(await scope.user());
    await m2Registry.mountPack('m2-pack', m2Pack, 100);
    const rev50 = await m2Registry.search('Dairy Milk Cadbury', { limit: 50 });
    expect(rev50.database[0]?.food.id).toBe('cdm-exact-reversed');
    const b100 = await m2Registry.search('burrito', { limit: 100 });
    const b150 = await m2Registry.search('burrito', { limit: 150 });
    expect(b150.database.slice(0, 100).map((c) => c.food.id)).toEqual(b100.database.map((c) => c.food.id));
    await m2Registry.close();

    // L1: User-only typo correction preserves requested quantity.
    const l1User = await scope.user();
    await new LibraryRepo(l1User).upsertCustomFood(
      food({
        id: 'my-broc',
        name: 'Broccoli',
        provenance_kind: 'user',
        source_pack_id: null,
        source_id: null,
        source_version: null,
      }),
    );
    const l1Registry = new FoodSourceRegistry(l1User);
    const l1Res = await l1Registry.search('30 g brocoli', { limit: 5 });
    expect(l1Res.requestedQuantity).toEqual({ amount: 30, unit: 'g' });
    expect(l1Res.correctedQuery).toBe('30 g Broccoli');
    await l1Registry.close();
  });

  it('passes Round 2 PR #36 review regressions (H1 personal/global units in ceilings, H2 custom-unit sort & duplicate demotion after eligibility, H3 stemmed plural & Indic DF, M1 limit 300 stability, M2 independent literal pins & 7+ word rotations, L1 colon pack IDs, L2 strict float boundary)', async () => {
    // H1 + L2: Personal and global units apply to calorie ceilings, and exact floating-point boundary (29 g * 100 kcal/100g = 29) is excluded by strict "under 29 kcal".
    const h1Pack = scope.open();
    await buildFixturePack(h1Pack, meta('h1-pack'), [
      {
        food: food({
          id: 'rice-heavy-cup',
          name: 'Jasmine Rice',
          basis: 'per_100g',
          serving_g: 50, // default 65 kcal (< 100), personal 1 cup = 150 g -> 2 cups = 390 kcal!
          nutrients: { ...food().nutrients, kcal: 130 },
        }),
      },
      {
        food: food({
          id: 'rice-light-cup',
          name: 'Puffed Rice',
          basis: 'per_100g',
          serving_g: 100, // default 150 kcal (> 100), personal 1 cup = 20 g -> 2 cups = 60 kcal (< 100)!
          nutrients: { ...food().nutrients, kcal: 150 },
        }),
      },
      {
        food: food({
          id: 'rice-global-cup',
          name: 'Steamed Rice',
          basis: 'per_100g',
          serving_g: 50, // default 65 kcal (< 100), global 1 cup = 120 g -> 2 cups = 312 kcal!
          nutrients: { ...food().nutrients, kcal: 130 },
        }),
      },
      {
        food: food({
          id: 'rice-exact-29',
          name: 'Plain Rice',
          basis: 'per_100g',
          serving_g: 100,
          nutrients: { ...food().nutrients, kcal: 100 }, // 29 g -> 28.999999999999996 in IEEE-754!
        }),
      },
    ]);
    const h1User = await scope.user();
    const h1Lib = new LibraryRepo(h1User);
    await h1Lib.upsertUserFoodUnit('h1-pack:rice-heavy-cup', { label: 'cup', grams: 150, ml: null });
    await h1Lib.upsertUserFoodUnit('h1-pack:rice-light-cup', { label: 'cup', grams: 20, ml: null });
    await h1Lib.upsertUserFoodUnit(GLOBAL_FOOD_UNITS_KEY, { label: 'cup', grams: 120, ml: null });
    const h1Registry = new FoodSourceRegistry(h1User);
    await h1Registry.mountPack('h1-pack', h1Pack, 100);

    const cupsUnder100 = await h1Registry.search('2 cups rice under 100 kcal', { limit: 10 });
    expect(cupsUnder100.database.map((c) => c.food.id)).toEqual(['rice-light-cup']);

    const strict29 = await h1Registry.search('29 g rice under 29 kcal', { limit: 10 });
    expect(strict29.database.some((c) => c.food.id === 'rice-exact-29')).toBe(false);
    await h1Registry.close();

    // H2: Custom-unit calorie sorting & duplicate demotion happen AFTER requested-serving eligibility.
    const h2CustomPack = scope.open();
    await buildFixturePack(h2CustomPack, meta('h2-custom'), [
      {
        food: food({
          id: 'rice-ineligible',
          name: 'Rice',
          basis: 'per_100g',
          serving_g: 100,
          units: [{ label: 'cup', grams: 200, ml: null }], // 1 cup = 260 kcal (>= 100 -> ineligible)
          nutrients: { ...food().nutrients, kcal: 130 },
        }),
      },
      {
        food: food({
          id: 'rice-eligible',
          name: 'Rice',
          basis: 'per_100g',
          serving_g: 100,
          units: [{ label: 'cup', grams: 50, ml: null }], // 1 cup = 65 kcal (< 100 -> eligible!)
          nutrients: { ...food().nutrients, kcal: 130 },
        }),
      },
      {
        food: food({
          id: 'rice-cakes',
          name: 'Rice Cakes',
          basis: 'per_100g',
          serving_g: 10,
          units: [{ label: 'cup', grams: 20, ml: null }], // 1 cup = 76 kcal (< 100)
          nutrients: { ...food().nutrients, kcal: 380 },
        }),
      },
    ]);
    const h2CustomRegistry = new FoodSourceRegistry(await scope.user());
    await h2CustomRegistry.mountPack('h2-custom', h2CustomPack, 100);
    const cupRiceRes = await h2CustomRegistry.search('1 cup rice under 100 kcal', { limit: 10 });
    expect(cupRiceRes.database.map((c) => c.food.id)).toEqual(['rice-eligible', 'rice-cakes']);
    expect(cupRiceRes.database[0]?.isDuplicateName).toBeUndefined();
    await h2CustomRegistry.close();

    // H3: Stemmed plural ("California burritos") and distinct Devanagari vowel signs ("दाल" vs "दिल") use accurate DF.
    const h3StemPack = scope.open();
    await buildFixturePack(h3StemPack, meta('h3-stem'), [
      ...Array.from({ length: 80 }, (_, i) => ({
        food: food({ id: `gen-b-${i}`, name: `Generic Burrito ${i}` }),
      })),
      { food: food({ id: 'cal-salad', name: 'California Salad' }) },
      ...Array.from({ length: 80 }, (_, i) => ({
        food: food({ id: `dil-${i}`, name: `दिल मिठाई ${i}` }),
      })),
      { food: food({ id: 'dal-1', name: 'दाल तड़का' }) },
    ]);
    const h3StemRegistry = new FoodSourceRegistry(await scope.user());
    await h3StemRegistry.mountPack('h3-stem', h3StemPack, 100);
    expect((await h3StemRegistry.search('California burritos', { limit: 10 })).database[0]?.food.id).toBe('cal-salad');
    const devRes = await h3StemRegistry.search('दाल दिल', { limit: 10 });
    expect(devRes.database[0]?.food.id).toBe('dal-1');
    await h3StemRegistry.close();

    // M1 + M2: Limit 250 -> 300 keeps prefix stability, independent literal pin survives 605 generic "Coke" rows,
    // and 7+ word reversed brand+name exact match is pinned independently of FTS window.
    const m2BigPack = scope.open();
    await buildFixturePack(m2BigPack, meta('m2-big'), [
      ...Array.from({ length: 605 }, (_, i) => ({
        food: food({ id: `coke-${i}`, name: 'Coke', basis: 'per_100ml', serving_ml: 250 }),
      })),
      { food: food({ id: 'coke-250-literal', name: '250 ml Coke', basis: 'per_100ml', serving_ml: 250 }) },
      ...Array.from({ length: 305 }, (_, i) => ({
        food: food({
          id: `long-fill-${i}`,
          name: `Dairy Milk Roast Almond Fruit Nut Cadbury Mix ${i}`,
        }),
      })),
      {
        food: food({
          id: 'long-exact-rev',
          name: 'Dairy Milk Roast Almond Fruit Nut',
          brand: 'Cadbury',
        }),
      },
    ]);
    const m2BigRegistry = new FoodSourceRegistry(await scope.user());
    await m2BigRegistry.mountPack('m2-big', m2BigPack, 100);
    expect((await m2BigRegistry.search('250 ml Coke', { limit: 10 })).database[0]?.food.id).toBe('coke-250-literal');
    expect(
      (await m2BigRegistry.search('Dairy Milk Roast Almond Fruit Nut Cadbury', { limit: 10 })).database[0]?.food.id,
    ).toBe('long-exact-rev');
    const c250 = await m2BigRegistry.search('coke', { limit: 250 });
    const c300 = await m2BigRegistry.search('coke', { limit: 300 });
    expect(c300.database.slice(0, 250).map((c) => c.food.id)).toEqual(c250.database.map((c) => c.food.id));
    await m2BigRegistry.close();

    // L1: Pack IDs containing colons ("custom:local") still receive learned history boost.
    const l1ColonPack = scope.open();
    await buildFixturePack(l1ColonPack, meta('custom:local'), [
      { food: food({ id: 'o1', name: 'Oats Bowl A', source_pack_id: 'custom:local', source_id: 'o1' }) },
      { food: food({ id: 'o2', name: 'Oats Bowl B', source_pack_id: 'custom:local', source_id: 'o2' }) },
      { food: food({ id: 'o3', name: 'Oats Bowl C', source_pack_id: 'custom:local', source_id: 'o3' }) },
    ]);
    const l1ColonUser = await scope.user();
    const l1ColonLib = new LibraryRepo(l1ColonUser);
    for (let i = 0; i < 8; i++) {
      await l1ColonLib.recordLearnedPortion('custom:local:o3', { amount: 100, unit: 'g' });
    }
    const l1ColonRegistry = new FoodSourceRegistry(l1ColonUser);
    await l1ColonRegistry.mountPack('custom:local', l1ColonPack, 100);
    expect((await l1ColonRegistry.search('oats bowl', { limit: 10 })).database[0]?.food.id).toBe('o3');
    await l1ColonRegistry.close();
  });
});
