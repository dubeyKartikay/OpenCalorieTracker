import { readFile, writeFile } from 'node:fs/promises';

const rows = [
  ...(await readFile('tools/brand-docs/dist/merged-catalog.jsonl', 'utf8'))
    .split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)),
  ...(await readFile('tools/first-party/dist/first-party.jsonl', 'utf8'))
    .split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)),
];

const MACROS = ['protein_g', 'carbs_g', 'fat_g'];
const KCAL_PER_GRAM = [4, 4, 9];
const known = value => Number.isFinite(value) && value >= 0;

// Energy shares (protein, carbs, fat) by dish class. Derived from the measured restaurant corpus
// where a class exists there, otherwise from standard composition for that product type.
const PRIORS = [
  [/black tea|green tea|iced tea|sprite|pulpy|orange juice|lemonade|soda|cola|bottled water|mineral water/i, [0, 1, 0]],
  [/steamed rice|plain rice|white rice/i, [0.08, 0.85, 0.07]],
  [/pizza/i, [0.18, 0.44, 0.38]],
  [/burger|whopper/i, [0.18, 0.36, 0.46]],
  [/fried chicken|wings|nugget|tender|popcorn|strips/i, [0.30, 0.20, 0.50]],
  [/wrap|roll|frankie|burrito|shawarma|sandwich|sub\b/i, [0.18, 0.45, 0.37]],
  [/ice cream|scoop|gelato|sundae|sorbet|kulfi|falooda/i, [0.06, 0.45, 0.49]],
  [/donut|doughnut|pastry|croissant|cookie|cake|brownie|muffin|bakery|bread/i, [0.10, 0.50, 0.40]],
  [/laddu|ladoo|halwa|barfi|rasgulla|gulab jamun|sweet|mithai|jalebi|soan/i, [0.07, 0.55, 0.38]],
  [/biryani|rice|pulao|thali|meal|bowl/i, [0.12, 0.60, 0.28]],
  [/salad|raita/i, [0.15, 0.30, 0.55]],
  [/chai|tea|coffee|latte|cappuccino|americano|espresso|shake|smoothie|juice|lassi|cooler|slush|soda|cola|drink|beverage/i, [0.10, 0.55, 0.35]],
  [/momo|dumpling/i, [0.15, 0.50, 0.35]],
  [/vada|pav|samosa|pakora|chaat|tikki|cutlet/i, [0.12, 0.48, 0.40]],
];

function shares(name) {
  for (const [pattern, value] of PRIORS) if (pattern.test(name)) return value;
  return [0.12, 0.50, 0.38];
}

const out = [];
for (const row of rows) {
  const macros = MACROS.map(key => row[key]);
  if (macros.every(known) || !known(row.kcal) || row.kcal === 0 || row.kcal > 4000) continue;
  // Keep declared macros and make room for declared sugar or saturated fat
  // before assigning the remaining energy to the missing nutrients.
  const minimum = [
    known(macros[0]) ? macros[0] : 0,
    known(macros[1]) ? macros[1] : known(row.sugar_g) ? row.sugar_g : 0,
    known(macros[2]) ? macros[2] : known(row.sat_fat_g) ? row.sat_fat_g : 0,
  ];
  const remaining = row.kcal - minimum.reduce((sum, grams, index) => sum + grams * KCAL_PER_GRAM[index], 0);
  if (remaining < -0.5) continue;
  const priors = shares(`${row.name} ${row.section ?? ''}`);
  const weights = priors.map((share, index) => known(macros[index]) ? 0 : share);
  const totalWeight = weights.reduce((sum, share) => sum + share, 0);
  if (totalWeight === 0 && remaining > 0.5) continue;
  const filled = macros.map((value, index) => known(value) ? value : minimum[index]
    + (totalWeight ? Math.max(remaining, 0) * weights[index] / totalWeight / KCAL_PER_GRAM[index] : 0));
  out.push({
    ...row,
    protein_g: filled[0],
    carbs_g: filled[1],
    fat_g: filled[2],
    source_scope: 'estimated',
    confidence: 'low',
    estimated: true,
    flags: [...(row.flags ?? []), 'macros_estimated'],
  });
}

await writeFile('tools/restaurant-pack/dist/estimated.jsonl', out.map(row => JSON.stringify(row)).join('\n'), 'utf8');
const byBrand = {};
for (const row of out) byBrand[row.brand_id] = (byBrand[row.brand_id] ?? 0) + 1;
console.log(JSON.stringify({ estimated: out.length, byBrand }, null, 2));
