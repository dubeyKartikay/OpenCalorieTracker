import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip } from 'node:zlib';
import { buildPack, validatePack } from '../../pack-builder/src/index.ts';

const CUISINE_LABELS = {
  'US': 'American',
  'Rest Middle Eastern': 'Middle Eastern',
  'Rest Caribbean': 'Caribbean',
  'UK': 'British (UK)',
  'Rest Eastern European': 'Eastern European',
};

const CATEGORY_LABELS = {
  main_dish: 'Main Dish',
  curry_stew: 'Curry & Stew',
  pasta_noodle: 'Pasta & Noodles',
  rice_grain: 'Rice & Grains',
  soup: 'Soup',
  salad: 'Salad',
  bread_baked: 'Bread & Baked',
  breakfast: 'Breakfast',
  appetizer_snack: 'Appetizer & Snack',
  dessert_sweet: 'Dessert & Sweet',
  beverage: 'Beverage',
  sauce_condiment: 'Sauce & Condiment',
  side_dish: 'Side Dish',
};

function cuisineLabel(cuisine) {
  return CUISINE_LABELS[cuisine] || cuisine || 'Other';
}

function normKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function cleanDisplay(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function rowToPackFood(row, usedIds) {
  const ps = row.per_serving;
  let id = row.rep_id;
  if (!id || usedIds.has(id)) {
    const h = createHash('sha256').update(`${row.cuisine}|${row.canonical_name}|${row.rep_id}`).digest('hex').slice(0, 12);
    id = `world:${h}`;
  }
  usedIds.add(id);

  const name = cleanDisplay(row.canonical_name);
  const seenAlias = new Set([normKey(name)]);
  const aliases = [];
  for (const cand of (row.aliases || [])) {
    const a = cleanDisplay(cand);
    const ak = normKey(a);
    if (a && ak && !seenAlias.has(ak) && a.length <= 120) {
      seenAlias.add(ak);
      aliases.push({ alias: a, lang: null });
      if (aliases.length >= 10) break;
    }
  }

  const servingG = Math.round(row.serving_g * 10) / 10;
  const catBase = CATEGORY_LABELS[row.category] || 'Dish';

  return {
    id,
    name,
    brand: null,
    category: `${cuisineLabel(row.cuisine)} · ${catBase}`,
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
    quality_score: 1.0,
    aliases,
    units: [{ label: '1 serving', grams: servingG, ml: null }],
    barcodes: [],
  };
}

async function readJsonlAny(filePath) {
  const rows = [];
  const src = filePath.endsWith('.gz')
    ? createReadStream(filePath).pipe(createGunzip())
    : createReadStream(filePath);
  const rl = createInterface({ input: src, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim()) rows.push(JSON.parse(line));
  }
  return rows;
}

async function main() {
  const { values } = parseArgs({
    options: {
      catalog: { type: 'string', default: 'tools/world-pipeline/dist/world_stage2_verified.jsonl.gz' },
      out: { type: 'string', default: 'assets/packs/world-dishes.octpack.sqlite' },
      version: { type: 'string', default: '2026.3-world-v3' },
    },
  });

  const outPath = resolve(values.out);
  await mkdir(dirname(outPath), { recursive: true });

  const rows = await readJsonlAny(resolve(values.catalog));
  const cuisines = new Set(rows.map(r => r.cuisine).filter(Boolean));
  const usedIds = new Set();
  const foods = rows.map(row => rowToPackFood(row, usedIds));
  foods.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

  console.log(`Building unified world pack with ${foods.length} foods across ${cuisines.size} cuisines -> ${outPath}`);

  const dataset = {
    meta: {
      pack_id: 'world-dishes',
      name: 'World Dishes',
      version: values.version,
      kind: 'reference',
      region: null,
      license: 'Local research build. Underlying source terms apply (RecipeDB CC BY-NC-SA 3.0, USDA SR Legacy, IFCT 2017).',
      attribution_text: `${foods.length.toLocaleString('en-US')} dishes across ${cuisines.size} world cuisines sourced from RecipeDB (Batra et al., IIIT-Delhi, CC BY-NC-SA 3.0). All 11 nutrients calculated deterministically from quantified ingredients using USDA FoodData Central SR Legacy and IFCT 2017 reference profiles.`,
      attribution_url: 'https://cosylab.iiitd.edu.in/recipedb/',
    },
    foods,
    warnings: [],
  };

  await buildPack(dataset, outPath, { overwrite: true });
  const report = validatePack(outPath);
  if (!report.valid) {
    console.error('Unified world pack validation failed:', report.errors);
    process.exit(1);
  }
  const sizeMb = Math.round((statSync(outPath).size / (1024 * 1024)) * 100) / 100;
  console.log(`Built & validated ${outPath} (${sizeMb} MB, ${foods.length} foods).`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
