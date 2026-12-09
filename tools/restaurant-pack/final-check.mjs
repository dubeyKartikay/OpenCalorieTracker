import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const path = process.argv[2] ?? 'assets/packs/indian-restaurants.octpack.sqlite';
const db = new DatabaseSync(path, { readOnly: true });
const meta = db.prepare('SELECT pack_id,name,version,kind,region,license,food_count FROM pack_meta').get();
console.log(meta);

const lookup = db.prepare('SELECT * FROM foods WHERE brand = ? AND name = ?');
const examples = [
  ["McDonald's India (CPRL)", 'Vanilla Shake', { kcal: 402.2, serving_ml: 300 }],
  ["McDonald's India (CPRL)", 'Vanilla Oreo Shake', { kcal: 554.3, serving_ml: 300 }],
  ["McDonald's India (CPRL)", 'Schweppes Packaged Water', { kcal: 0, serving_ml: 500 }],
  ["McDonald's India (HRPL)", 'Saucy Wrap - Aloo', { kcal: 386.9, serving_g: 147 }],
  ["Domino's India", 'Cheese n Corn (Hand Tossed Regular) · 4 slices', { kcal: 709, protein_g: 24, carbs_g: 92, fat_g: 26, quality_score: 95 }],
  ["Domino's India", 'Pizza Mania Capsicum (Hand Tossed) · 4 slices', { kcal: 545 }],
  ["Domino's India", 'Cheesy Dip', { kcal: 55 }],
  ['KFC India', '3 Pc HC', { kcal: 960, protein_g: 58, serving_g: 330 }],
  ['KFC India', '4 Pc Piripiri Strips', { kcal: 538, serving_g: 180 }],
  ['Barbeque Nation', 'CHICKEN SEEKH ROLL', { kcal: 701.1, basis: 'per_serving', serving_g: 350 }],
  ['Theobroma', 'Eggless Fresh Cream Pineapple Pastry [1 Piece]', { kcal: 124.5, serving_g: 50 }],
  ['Starbucks India', 'Iced Tall Reserve Sparkling Espresso with Mint', { kcal: 42, serving_ml: 354 }],
  ['Tim Hortons India', 'Chocolate Brownie', { kcal: 402, serving_g: 85 }],
  ['PizzaExpress India', 'Marinara Pizza (8-inch)', { kcal: 641.6, serving_g: 293 }],
  ['PizzaExpress India', '14" Romana Chicken & Pineapple Chutney Pizza', { kcal: 1160.8, serving_g: 481 }],
  ['Subway India', 'Chicken Teriyaki (6-inch Sub)', { kcal: 407, serving_g: 274 }],
  ['Subway India', 'Chicken Teriyaki (Protein Add-on)', { kcal: 67, serving_g: 60 }],
  ['KFC India', 'Paneer Zinger Meal (Paneer Zinger + Regular Fries + Regular Pepsi)', { kcal: 1040, serving_g: 630 }],
  ['Faasos', 'Tangy Falafel Corn Salsa Wrap [New & Improved]', { kcal: 808 }],
  ['Faasos', 'Tangy Falafel Corn Salsa Wrap', { kcal: 870 }],
  ['Theobroma', 'Dark Chocolate Mousse Pastry (Gluten Free) [1 Piece]', { kcal: 373.1, serving_g: 106 }],
];
for (const [brand, name, expected] of examples) {
  const rows = lookup.all(brand, name);
  assert.equal(rows.length, 1, `${brand} / ${name}`);
  for (const [field, value] of Object.entries(expected)) {
    assert.equal(rows[0][field], value, `${brand} / ${name} / ${field}`);
  }
}

const slice = db.prepare("SELECT grams FROM food_units WHERE food_id = ? AND label = 'slice'");
const pizza = lookup.get('Pizza Hut India', 'Margherita Pizza (Personal)');
assert.equal(slice.get(pizza.id)?.grams, 62);
assert.equal(pizza.kcal * slice.get(pizza.id).grams / pizza.serving_g, pizza.kcal / 4);
assert.equal(db.prepare('SELECT count(*) AS n FROM foods_fts').get().n, meta.food_count);
console.log(`${examples.length} source checks passed, plus pizza slice and search index checks.`);

const excluded = db.prepare(`SELECT id,name FROM foods WHERE quality_score < 90
  OR category LIKE 'Estimated%' OR category LIKE 'US menu%' OR brand LIKE 'Papa John%'
  OR name IN ('Pepsi)', 'Protein Bread', 'Chicken Bhuna Wrap', '14" Romana American')
  OR sugar_g > carbs_g + 0.51 OR sat_fat_g > fat_g + 0.51
  OR (serving_g IS NOT NULL AND protein_g + carbs_g + fat_g >
      CASE WHEN basis = 'per_100g' THEN 102.1 ELSE serving_g + 2.1 END)
  OR length(name) - length(replace(name, '(', '')) <> length(name) - length(replace(name, ')', ''))`).all();
assert.deepEqual(excluded, []);
assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

const review = JSON.parse(readFileSync(new URL('./source-review.json', import.meta.url), 'utf8'));
const byId = db.prepare('SELECT name,kcal,basis,serving_g,serving_ml FROM foods WHERE id = ?');
const failures = review.filter(({ id, name, kcal, basis, grams, ml }) => {
  const row = byId.get(id);
  return !row || row.name !== name || row.kcal !== kcal || row.basis !== basis
    || row.serving_g !== grams || row.serving_ml !== ml;
});
console.log(`Source review: ${review.length - failures.length}/${review.length} checked entries matched.`);
assert.deepEqual(failures, []);

const search = db.prepare(`SELECT foods.name, foods.brand, foods.kcal, foods.category
  FROM foods_fts JOIN foods ON foods.id = foods_fts.food_id
  WHERE foods_fts MATCH ? ORDER BY bm25(foods_fts) LIMIT 3`);

for (const term of ['biryani', 'paneer', 'dosa', 'vada', 'chai', 'pizza', 'burger', 'ice cream']) {
  const rows = search.all(`"${term}"*`);
  console.log(`\n${term}: ${rows.length}`);
  for (const row of rows) console.log('  ', row.name, '|', row.brand, '|', row.kcal, 'kcal |', row.category);
}

const brands = db.prepare('SELECT COUNT(DISTINCT brand) AS n FROM foods').get();
const estimated = db.prepare("SELECT COUNT(*) AS n FROM foods WHERE category LIKE 'Estimated%'").get();
console.log('\nbrands', brands.n, 'estimated', estimated.n, 'total', meta.food_count);
db.close();
