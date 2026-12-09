import { readFile, writeFile, mkdir } from 'node:fs/promises';

const INPUT = process.argv[2] ?? 'tools/brand-docs/dist/merged-catalog.jsonl';
const OUT_JSON = process.argv[3] ?? 'tools/restaurant-pack/dist/indian-restaurants.pack.json';
const OUT_REPORT = process.argv[4] ?? 'tools/restaurant-pack/dist/indian-restaurants.report.json';

const readJsonl = async path =>
  (await readFile(path, 'utf8')).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));

const rows = [
  ...await readJsonl(INPUT),
  ...await readJsonl('tools/first-party/dist/first-party.jsonl'),
];

const cleanName = value => String(value ?? '')
  .normalize('NFKC')
  .replace(/[\u00a0\u2007\u202f]/g, ' ')
  .replace(/[\u200b-\u200d\ufeff]/g, '')
  .replace(/&amp;/gi, '&')
  .replace(/[\u2018\u2019]/g, "'")
  .replace(/[\u201c\u201d]/g, '"')
  .replace(/\s+/g, ' ')
  .replace(/\s+([,.;:!?])/g, '$1')
  .replace(/^[\s\-–—:;,./|]+|[\s\-–—:;,./|]+$/g, '')
  .trim();

const keyName = value => cleanName(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const keyServing = value => String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

const slug = value => value.toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 60);

const num = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const round1 = value => (value === null ? null : Math.round(value * 10) / 10);

function gramsFromText(value) {
  const text = String(value ?? '');
  const kg = text.match(/(\d+(?:\.\d+)?)\s*kg\b/i);
  if (kg) return Number(kg[1]) * 1000;
  const grams = text.match(/(\d+(?:\.\d+)?)\s*(?:g|gm|gms|grams?)\b/i);
  if (!grams) return null;
  const before = text.slice(Math.max(0, grams.index - 16), grams.index);
  // "Protein (37g)" is a protein claim, not a net weight.
  if (/protein\s*\(?\s*$/i.test(before)) return null;
  return Number(grams[1]);
}

const SCOPE_RANK = { 'brand-first-party': 3, 'brand-menu': 2, aggregator: 1 };

const excluded = {
  non_india_or_estimated: 0,
  missing_macros: 0,
  atwater_mismatch: 0,
  implausible_kcal: 0,
  implausible_density: 0,
  inconsistent_nutrients: 0,
  unverified_basis: 0,
  junk_name: 0,
  empty_name: 0,
  duplicate: 0,
  conflicting_duplicate: 0,
};

const JUNK_NAME = /^(?:\[?\d+\s*(?:ct|pc|pcs|piece|pieces|g|kg|ml)\]?|combo|item|test|tbd|none|vegetarian|vegan|no allergens|n\/a)$/i;

// In the Barbeque Nation table, dish names are uppercase and the adjacent
// allergen column uses title case. Preserve an actual dish ending in FISH.
const BARBEQUE_ALLERGENS = /(?:[ ,/]+(?:Milk(?: Products)?|Nuts?|Soy|Soya|Wheat|Gluten|Egg|Fish|Sesame|Mustard|Celery|Sulphites|N\/A))+$/;

const candidates = [];
for (const row of rows) {
  const scope = row.source_scope ?? 'aggregator';
  if (!Object.hasOwn(SCOPE_RANK, scope) || (row.region && row.region !== 'IN') || row.estimated) {
    excluded.non_india_or_estimated += 1;
    continue;
  }
  let cleaned = cleanName(row.name);
  if (row.brand_id === 'faasos') {
    cleaned = cleaned.replace(/^\[Chef Recommended\]\s*|\s*\[Chef Recommended\]$/gi, '')
      .replace(/^\[New & Improved\]\s*(.+)$/i, '$1 [New & Improved]');
  }
  const name = row.brand_id === 'barbeque-nation' ? cleaned.replace(BARBEQUE_ALLERGENS, '') : cleaned;
  if (!name || name.length < 2) { excluded.empty_name += 1; continue; }
  if (JUNK_NAME.test(name) || !/[a-z]/i.test(name)) { excluded.junk_name += 1; continue; }
  const kcal = num(row.kcal);
  const protein = num(row.protein_g);
  const carbs = num(row.carbs_g);
  const fat = num(row.fat_g);
  if (kcal === null || [protein, carbs, fat].some(value => value === null || value < 0)) {
    excluded.missing_macros += 1;
    continue;
  }
  if (kcal < 0 || kcal > 4000) { excluded.implausible_kcal += 1; continue; }
  if (row.sugar_g > carbs + 2 || row.sat_fat_g > fat + 2) {
    excluded.inconsistent_nutrients += 1;
    continue;
  }
  const macroKcal = protein * 4 + carbs * 4 + fat * 9;
  const atwater = kcal > 0 ? Math.abs(macroKcal - kcal) / kcal : (macroKcal > 0.5 ? Infinity : 0);
  if (atwater > 0.25 && Math.abs(macroKcal - kcal) > 0.5) { excluded.atwater_mismatch += 1; continue; }

  // Zomato floats a nutrition block with no stated serving; at least one Bikanervala row is
  // demonstrably per-100 g although the listing names a 1 kg pack. Exclude rather than guess.
  if (row.platform === 'zomato' && !row.serving_description && !row.serving_grams) {
    excluded.unverified_basis += 1;
    continue;
  }
  // The outlet lists whole 280 g loaves with values that appear to describe
  // 100 g, without stating a nutrition basis. Its Protein Bread also repeats
  // the milk bread's panel and declares a different protein amount in the text.
  if (row.brand_id === 'blue-tokai' && scope === 'aggregator'
    && (/\bbread \(280 gms\)$/i.test(name) || name === 'Protein Bread')) {
    excluded.unverified_basis += 1;
    continue;
  }

  const servingDescription = cleanName(row.serving_description) || null;
  const declaredMl = servingDescription?.match(/(\d+(?:\.\d+)?)\s*ml\b/i)?.[1];
  const volume = num(row.serving_ml) ?? (declaredMl ? Number(declaredMl) : null);
  const servingGrams = num(row.serving_grams) ?? gramsFromText(servingDescription);
  const grams = row.basis === 'per_100g' ? 100 : volume === null ? servingGrams ?? gramsFromText(name) : null;
  if (grams !== null && grams > 0 && kcal / grams > 9.5) {
    excluded.implausible_density += 1;
    continue;
  }

  const lower = name.toLowerCase();
  const FRAGMENT = /^(mix|aloo|full|bun\)|dip|mac|oreo|ddx|\(extra\)|for coffee\)|coffee\)|.*\d{2}-[a-z]{3}-\d{2}.*)$/i;
  if (FRAGMENT.test(name)) {
    excluded.junk_name += 1;
    continue;
  }
  const repeated = /\b(burger|fries|shake|wrap|pizza)\s+\1\b/.test(lower);
  const packaging = /^\[?(?:single|slice)\]?$/.test(lower);
  if (repeated || packaging || /^(milk|egg|nut|nuts|oat|barley|soy|soya|wheat)\s+non$/i.test(lower)) { excluded.junk_name += 1; continue; }
  if (row.brand_id === 'mainland-china' && /\b(and|with|in|of)$/.test(lower)) {
    excluded.junk_name += 1;
    continue;
  }
  if (grams !== null && grams > 0 && protein + carbs + fat > grams + 2) {
    excluded.implausible_density += 1;
    continue;
  }
  candidates.push({
    row, name, kcal, protein, carbs, fat, scope,
    servingDescription, servingGrams, volume,
    key: `${row.brand_id}|${keyName(name)}|${keyServing(servingDescription)}|${row.basis ?? 'per_serve'}`,
    rank: (SCOPE_RANK[scope] ?? 0) * 100 + (row.confidence === 'high' ? 20 : row.confidence === 'medium' ? 10 : 0),
  });
}

const best = new Map();
for (const candidate of candidates) {
  const existing = best.get(candidate.key);
  if (!existing) { best.set(candidate.key, { ...candidate, minKcal: candidate.kcal, maxKcal: candidate.kcal }); continue; }
  excluded.duplicate += 1;
  if (candidate.rank > existing.rank) {
    best.set(candidate.key, { ...candidate, minKcal: candidate.kcal, maxKcal: candidate.kcal });
  } else if (candidate.rank === existing.rank) {
    existing.minKcal = Math.min(existing.minKcal, candidate.kcal);
    existing.maxKcal = Math.max(existing.maxKcal, candidate.kcal);
  }
}
for (const [key, candidate] of best) {
  if (candidate.maxKcal - candidate.minKcal > Math.max(5, candidate.maxKcal * 0.05)) {
    best.delete(key);
    excluded.conflicting_duplicate += 1;
  }
}

const usedIds = new Set();
const nameCounts = new Map();
for (const candidate of best.values()) {
  const key = `${candidate.row.brand_id}|${keyName(candidate.name)}`;
  nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
}

const foods = [];
for (const candidate of [...best.values()].sort((a, b) =>
  a.row.brand_id.localeCompare(b.row.brand_id) || a.name.localeCompare(b.name))) {
  const { row } = candidate;
  let name = candidate.name;
  // Same dish sold in several sizes/formats: keep the size in the name so they are distinguishable.
  if (candidate.servingDescription && nameCounts.get(`${row.brand_id}|${keyName(name)}`) > 1
    && !name.toLowerCase().includes(candidate.servingDescription.toLowerCase())) {
    name = `${name} (${candidate.servingDescription})`;
  }
  const base = `${slug(row.brand_id)}-${slug(name)}`;
  let id = base || `food-${foods.length}`;
  let suffix = 2;
  while (usedIds.has(id)) { id = `${base}-${suffix}`; suffix += 1; }
  usedIds.add(id);

  // The search list shows the food name, so include the portion when the
  // Domino's guide gives a count instead of a weight.
  if (row.brand_id === 'dominos' && /^(?:\d+ slices|[2-9] servings)$/.test(candidate.servingDescription ?? '')) {
    name = `${name} · ${candidate.servingDescription}`;
  }
  if (row.brand_id === 'theobroma' && candidate.servingGrams) {
    const packSize = name.match(/\[([\d.]+)\s*(g|kg|pieces)\]/i);
    if (packSize && (packSize[2].toLowerCase() === 'pieces'
      || Number(packSize[1]) * (packSize[2].toLowerCase() === 'kg' ? 1000 : 1) !== candidate.servingGrams)) {
      name = `${name} · ${candidate.servingDescription} serving`;
    }
  }
  if (row.brand_id === 'pizzaexpress' && /^8\W+PIZZA$/i.test(row.section) && !/\b8-inch\b/i.test(name)) {
    name = `${name} (8-inch)`;
  }

  const isFirstParty = candidate.scope === 'brand-first-party';
  const section = cleanName(row.section) || null;
  const category = section ?? (isFirstParty ? 'Menu' : 'Restaurant menu');

  const food = {
    id,
    name,
    brand: cleanName(row.brand),
    category,
    prep_state: 'prepared',
    basis: ['per_100g', 'per_100ml'].includes(row.basis) ? row.basis : 'per_serving',
    kcal: round1(candidate.kcal),
    protein_g: round1(candidate.protein),
    carbs_g: round1(candidate.carbs),
    fat_g: round1(candidate.fat),
  };
  const optional = {
    fiber_g: num(row.fibre_g),
    sugar_g: row.sugar_g > candidate.carbs + 0.5 ? null : num(row.sugar_g),
    sat_fat_g: row.sat_fat_g > candidate.fat + 0.5 ? null : num(row.sat_fat_g),
    sodium_mg: num(row.sodium_mg),
  };
  for (const [key, value] of Object.entries(optional)) if (value !== null) food[key] = round1(value);
  if (candidate.servingGrams !== null && candidate.servingGrams > 0) food.serving_g = round1(candidate.servingGrams);
  if (candidate.volume > 0) food.serving_ml = candidate.volume;
  if (candidate.servingDescription && (food.serving_g || food.serving_ml)) {
    food.units = [{
      label: candidate.servingDescription,
      grams: food.serving_g ?? null,
      ml: food.serving_ml ?? null,
    }];
    if (row.slice_count > 1 && food.serving_g) {
      food.units.push({ label: 'slice', grams: food.serving_g / row.slice_count, ml: null });
    }
  }
  food.quality_score = isFirstParty ? 95 : 90;
  foods.push(food);
}

const pack = {
  pack_meta: {
    pack_id: 'indian-restaurants',
    name: 'Indian restaurants',
    version: '2026.12.03.2',
    kind: 'branded',
    region: 'IN',
    license: 'NOASSERTION',
    attribution_text: 'Calories and macronutrients come from nutrition guides, public outlet listings and menus for restaurants in India. Brand guides and public menu listings may publish rounded values.',
    attribution_url: null,
  },
  foods,
};

await mkdir('tools/restaurant-pack/dist', { recursive: true });
await writeFile(OUT_JSON, JSON.stringify(pack, null, 2), 'utf8');

const HEADER = ['id', 'name', 'brand', 'category', 'basis', 'kcal', 'protein_g', 'carbs_g', 'fat_g', 'fiber_g', 'sugar_g', 'sat_fat_g', 'sodium_mg', 'serving_g', 'serving_ml', 'unit_label', 'quality_score'];
const escape = value => {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
const csv = [HEADER.join(','), ...foods.map(food => HEADER.map(key => {
  if (key === 'unit_label') return escape(food.units?.[0]?.label ?? '');
  return escape(food[key]);
}).join(','))].join('\n');
await writeFile('tools/restaurant-pack/dist/indian-restaurants.csv', csv, 'utf8');
await writeFile(OUT_REPORT, JSON.stringify({
  inputRows: rows.length,
  foods: foods.length,
  excluded,
  byBrand: Object.fromEntries([...new Set(foods.map(f => f.brand))].map(brand => [brand, foods.filter(f => f.brand === brand).length])),
  byScope: { india: foods.length },
  units: foods.reduce((count, food) => count + (food.units?.length ?? 0), 0),
  withServingGrams: foods.filter(f => f.serving_g).length,
}, null, 2), 'utf8');
console.log(JSON.stringify({ foods: foods.length, excluded }, null, 2));
