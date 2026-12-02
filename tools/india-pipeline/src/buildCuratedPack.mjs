import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { buildPack, validatePack } from '../../pack-builder/src/index.ts';
import { readConfig } from './config.mjs';
import { key, NUTRIENTS } from './sources.mjs';
import { loadCompleteProfiles } from './ingredientParserV2.mjs';

const DEFAULT_CATALOG = 'tools/india-pipeline/dist/curated/nutrition_v2/verified_nutrition_catalog.jsonl.gz';
const DEFAULT_CONFIG = 'tools/india-pipeline/dist/original100-fallback/inputs.json';
const DEFAULT_OUT = 'tools/india-pipeline/dist/final/india.octpack.sqlite';

const CATEGORY_LABELS = {
  curry: 'Indian Curry',
  dal: 'Indian Dal & Lentils',
  sabzi: 'Indian Sabzi & Vegetables',
  rice: 'Indian Rice & Biryani',
  flatbread: 'Indian Bread & Roti',
  breakfast: 'Indian Breakfast',
  snack: 'Indian Snack & Chaat',
  sweet: 'Indian Sweet & Dessert',
  beverage: 'Indian Beverage',
  chutney_pickle: 'Indian Chutney & Pickle',
  raita_salad: 'Indian Raita & Salad',
  soup_rasam: 'Indian Soup & Rasam',
  other: 'Indian Dish',
};

function cleanDisplay(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function buildFoodFromDish(dish, usedIds) {
  const nut = dish.nutrition;
  const ps = nut?.per_serving;
  if (!ps || !Number.isFinite(ps.kcal) || !Number.isFinite(ps.protein_g) || !Number.isFinite(ps.carbs_g) || !Number.isFinite(ps.fat_g)) {
    return null;
  }

  let id = dish.rep_id;
  if (!id || usedIds.has(id)) {
    const h = createHash('sha256').update(`${dish.canonical_key}|${dish.variant_sig}|${dish.rep_id}`).digest('hex').slice(0, 12);
    id = `in:${h}`;
  }
  usedIds.add(id);

  const name = cleanDisplay(dish.canonical_name);
  if (!name) return null;

  const seenAlias = new Set([key(name)]);
  const aliases = [];
  for (const cand of [dish.rep_name, ...(dish.aliases || [])]) {
    const a = cleanDisplay(cand).replace(/\s+recipe\s*$/i, '').trim();
    const ak = key(a);
    if (a && ak && !seenAlias.has(ak) && a.length <= 120) {
      seenAlias.add(ak);
      aliases.push({ alias: a, lang: null });
      if (aliases.length >= 12) break;
    }
  }

  const servingG = Number.isFinite(nut.serving_g) && nut.serving_g > 0 ? Math.round(nut.serving_g * 10) / 10 : null;
  const units = [];
  if (servingG) {
    units.push({ label: '1 serving', grams: servingG, ml: null });
  }

  const food = {
    id,
    name,
    brand: null,
    category: CATEGORY_LABELS[dish.dish_category] || 'Indian Dish',
    prep_state: 'prepared',
    basis: 'per_serving',
    serving_g: servingG,
    serving_ml: null,
    kcal: Math.max(0, ps.kcal),
    protein_g: Math.max(0, ps.protein_g),
    carbs_g: Math.max(0, ps.carbs_g),
    fat_g: Math.max(0, ps.fat_g),
    fiber_g: ps.fiber_g !== null ? Math.max(0, ps.fiber_g) : null,
    sugar_g: ps.sugar_g !== null ? Math.max(0, ps.sugar_g) : null,
    sat_fat_g: ps.sat_fat_g !== null ? Math.max(0, ps.sat_fat_g) : null,
    sodium_mg: ps.sodium_mg !== null ? Math.max(0, ps.sodium_mg) : null,
    calcium_mg: ps.calcium_mg !== null ? Math.max(0, ps.calcium_mg) : null,
    iron_mg: ps.iron_mg !== null ? Math.max(0, ps.iron_mg) : null,
    potassium_mg: ps.potassium_mg !== null ? Math.max(0, ps.potassium_mg) : null,
    quality_score: nut.quality_score ?? null,
    aliases,
    units,
    barcodes: [],
  };
  return food;
}

function buildFoodFromIfct(profile, usedIds) {
  if (usedIds.has(profile.id)) return null;
  usedIds.add(profile.id);
  const v = profile.values;
  const seenAlias = new Set([key(profile.name)]);
  const aliases = [];
  for (const a of (profile.aliases || [])) {
    const clean = cleanDisplay(a);
    const ak = key(clean);
    if (clean && ak && !seenAlias.has(ak) && clean.length <= 120) {
      seenAlias.add(ak);
      aliases.push({ alias: clean, lang: null });
    }
  }
  const round = (n, x) => {
    if (!Number.isFinite(x)) return null;
    if (x < 0) return 0;
    return (n === 'kcal' || n === 'sodium_mg' || n === 'calcium_mg' || n === 'potassium_mg')
      ? Math.round(x * 10) / 10
      : Math.round(x * 100) / 100;
  };
  return {
    id: profile.id,
    name: profile.name,
    brand: null,
    category: `IFCT 2017 · ${profile.group || 'Base Ingredient'}`,
    prep_state: 'raw',
    basis: 'per_100g',
    serving_g: 100,
    serving_ml: null,
    kcal: round('kcal', v.kcal) ?? 0,
    protein_g: round('protein_g', v.protein_g) ?? 0,
    carbs_g: round('carbs_g', v.carbs_g) ?? 0,
    fat_g: round('fat_g', v.fat_g) ?? 0,
    fiber_g: round('fiber_g', v.fiber_g),
    sugar_g: round('sugar_g', v.sugar_g),
    sat_fat_g: round('sat_fat_g', v.sat_fat_g),
    sodium_mg: round('sodium_mg', v.sodium_mg),
    calcium_mg: round('calcium_mg', v.calcium_mg),
    iron_mg: round('iron_mg', v.iron_mg),
    potassium_mg: round('potassium_mg', v.potassium_mg),
    quality_score: 1.0,
    aliases,
    units: [],
    barcodes: [],
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      catalog: { type: 'string', default: DEFAULT_CATALOG },
      config: { type: 'string', default: DEFAULT_CONFIG },
      out: { type: 'string', default: DEFAULT_OUT },
      includeIfct: { type: 'boolean', default: true },
      version: { type: 'string', default: '2026.1-curated-11nut' },
    },
  });

  const outPath = resolve(values.out);
  await mkdir(join(outPath, '..'), { recursive: true });

  const { config } = await readConfig(values.config);
  const ctx = await loadCompleteProfiles(config);

  const foods = [];
  const usedIds = new Set();
  let dishCount = 0;
  let ifctCount = 0;

  const rl = createInterface({ input: createReadStream(resolve(values.catalog)).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const dish = JSON.parse(line);
    const f = buildFoodFromDish(dish, usedIds);
    if (f) {
      foods.push(f);
      dishCount++;
    }
  }

  if (values.includeIfct) {
    for (const [, p] of ctx.profiles) {
      if (p.sourceKind !== 'ifct') continue;
      const f = buildFoodFromIfct(p, usedIds);
      if (f) {
        foods.push(f);
        ifctCount++;
      }
    }
  }

  console.log(`Building pack with ${foods.length} total foods (${dishCount} curated Indian dishes + ${ifctCount} IFCT 2017 base ingredients)...`);

  const dataset = {
    meta: {
      pack_id: 'india-curated',
      name: 'Indian Dishes & IFCT 2017 Ingredients',
      version: values.version,
      kind: 'regional',
      region: 'IN',
      license: 'Local research build. Underlying source terms apply (IFCT 2017, USDA SR Legacy, IndicRecipeNutri CC BY-NC-SA 4.0, RecipeDB CC BY-NC-SA 3.0).',
      attribution_text: 'Nutrition computed strictly from quantified ingredients using Indian Food Composition Tables 2017 (Longvah et al., ICMR-NIN) and USDA FoodData Central SR Legacy. Dish corpus curated from IndicRecipeNutri (Badgujar, Borde & Gurav, CC BY-NC-SA 4.0) and RecipeDB (Batra et al., IIIT-Delhi, CC BY-NC-SA 3.0).',
      attribution_url: 'https://www.nin.res.in/ebooks/IFCT2017.pdf',
    },
    foods,
    warnings: [],
  };

  const result = await buildPack(dataset, outPath, { overwrite: true });
  const validation = validatePack(outPath);

  // Quick FTS smoke queries
  const db = new DatabaseSync(outPath, { readOnly: true });
  const ftsTests = ['palak paneer', 'masala dosa', 'ragi dosa', 'samosa', 'dal tadka', 'butter chicken', 'jalebi', 'idli', 'poha', 'rajma'];
  const ftsResults = {};
  for (const q of ftsTests) {
    const hits = db.prepare(`
      SELECT f.name, f.basis, f.serving_g, f.kcal, f.protein_g, f.carbs_g, f.fat_g, f.sugar_g, f.sodium_mg
      FROM foods_fts s JOIN foods f ON f.id = s.food_id
      WHERE foods_fts MATCH ? LIMIT 3
    `).all(q);
    ftsResults[q] = hits.map(h => `${h.name} (${h.kcal} kcal, P=${h.protein_g} C=${h.carbs_g} F=${h.fat_g} Sug=${h.sugar_g} Na=${h.sodium_mg})`);
  }
  db.close();

  const summary = {
    output: outPath,
    file_size_mb: +(statSync(outPath).size / (1024 * 1024)).toFixed(2),
    valid: validation.valid,
    errors: validation.errors,
    counts: validation.counts,
    dish_count: dishCount,
    ifct_base_count: ifctCount,
    coverage: Object.fromEntries(
      Object.entries(validation.coverage).map(([k, v]) => [k, `${v.known}/${validation.counts.foods} (${v.percent.toFixed(1)}%)`]),
    ),
    fts_smoke_tests: ftsResults,
  };
  await writeFile(join(outPath, '..', 'india_pack_build_summary.json'), JSON.stringify(summary, null, 2));

  console.log('\n=== FINAL PACK BUILD & VALIDATION REPORT ===');
  console.log(JSON.stringify(summary, null, 2));
}

if (import.meta.main) {
  main().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
