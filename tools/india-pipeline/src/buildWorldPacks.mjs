import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip } from 'node:zlib';
import { buildPack, validatePack } from '../../pack-builder/src/index.ts';
import { key } from './sources.mjs';

const DEFAULT_CATALOG = 'tools/india-pipeline/dist/recipe-db-world/nutrition_world/verified_nutrition_catalog.jsonl.gz';
const DEFAULT_OUT_DIR = 'tools/india-pipeline/dist/world-packs';

// Clean slug, display label, and ISO-3166-1 alpha-2 region code for every RecipeDB cuisine
const CUISINE_META = {
  'Italian': { slug: 'italian', label: 'Italian', region: 'IT' },
  'Mexican': { slug: 'mexican', label: 'Mexican', region: 'MX' },
  'Canadian': { slug: 'canadian', label: 'Canadian', region: 'CA' },
  'French': { slug: 'french', label: 'French', region: 'FR' },
  'Argentine': { slug: 'argentine', label: 'Argentine', region: 'AR' },
  'Indian': { slug: 'indian', label: 'Indian', region: 'IN' },
  'Chinese': { slug: 'chinese', label: 'Chinese', region: 'CN' },
  'US': { slug: 'american', label: 'American', region: 'US' },
  'Australian': { slug: 'australian', label: 'Australian', region: 'AU' },
  'Greek': { slug: 'greek', label: 'Greek', region: 'GR' },
  'English': { slug: 'english', label: 'English', region: 'GB' },
  'Thai': { slug: 'thai', label: 'Thai', region: 'TH' },
  'German': { slug: 'german', label: 'German', region: 'DE' },
  'Irish': { slug: 'irish', label: 'Irish', region: 'IE' },
  'Nigerian': { slug: 'nigerian', label: 'Nigerian', region: 'NG' },
  'Rest Middle Eastern': { slug: 'middle-eastern', label: 'Middle Eastern', region: null },
  'Rest Caribbean': { slug: 'caribbean', label: 'Caribbean', region: null },
  'Spanish': { slug: 'spanish', label: 'Spanish', region: 'ES' },
  'Japanese': { slug: 'japanese', label: 'Japanese', region: 'JP' },
  'Swedish': { slug: 'swedish', label: 'Swedish', region: 'SE' },
  'Moroccan': { slug: 'moroccan', label: 'Moroccan', region: 'MA' },
  'Swiss': { slug: 'swiss', label: 'Swiss', region: 'CH' },
  'New Zealander': { slug: 'new-zealander', label: 'New Zealander', region: 'NZ' },
  'Scottish': { slug: 'scottish', label: 'Scottish', region: 'GB' },
  'Russian': { slug: 'russian', label: 'Russian', region: 'RU' },
  'Polish': { slug: 'polish', label: 'Polish', region: 'PL' },
  'Dutch': { slug: 'dutch', label: 'Dutch', region: 'NL' },
  'Vietnamese': { slug: 'vietnamese', label: 'Vietnamese', region: 'VN' },
  'Portuguese': { slug: 'portuguese', label: 'Portuguese', region: 'PT' },
  'Korean': { slug: 'korean', label: 'Korean', region: 'KR' },
  'Hungarian': { slug: 'hungarian', label: 'Hungarian', region: 'HU' },
  'Filipino': { slug: 'filipino', label: 'Filipino', region: 'PH' },
  'Cuban': { slug: 'cuban', label: 'Cuban', region: 'CU' },
  'Lebanese': { slug: 'lebanese', label: 'Lebanese', region: 'LB' },
  'Brazilian': { slug: 'brazilian', label: 'Brazilian', region: 'BR' },
  'Turkish': { slug: 'turkish', label: 'Turkish', region: 'TR' },
  'Norwegian': { slug: 'norwegian', label: 'Norwegian', region: 'NO' },
  'Danish': { slug: 'danish', label: 'Danish', region: 'DK' },
  'Indonesian': { slug: 'indonesian', label: 'Indonesian', region: 'ID' },
  'Pakistani': { slug: 'pakistani', label: 'Pakistani', region: 'PK' },
  'Honduran': { slug: 'honduran', label: 'Honduran', region: 'HN' },
  'Belgian': { slug: 'belgian', label: 'Belgian', region: 'BE' },
  'Austrian': { slug: 'austrian', label: 'Austrian', region: 'AT' },
  'Egyptian': { slug: 'egyptian', label: 'Egyptian', region: 'EG' },
  'Czech': { slug: 'czech', label: 'Czech', region: 'CZ' },
  'Peruvian': { slug: 'peruvian', label: 'Peruvian', region: 'PE' },
  'Puerto Rican': { slug: 'puerto-rican', label: 'Puerto Rican', region: 'PR' },
  'Malaysian': { slug: 'malaysian', label: 'Malaysian', region: 'MY' },
  'Welsh': { slug: 'welsh', label: 'Welsh', region: 'GB' },
  'UK': { slug: 'british', label: 'British (UK)', region: 'GB' },
  'Chilean': { slug: 'chilean', label: 'Chilean', region: 'CL' },
  'Colombian': { slug: 'colombian', label: 'Colombian', region: 'CO' },
  'Ethiopian': { slug: 'ethiopian', label: 'Ethiopian', region: 'ET' },
  'Finnish': { slug: 'finnish', label: 'Finnish', region: 'FI' },
  'Saudi Arabian': { slug: 'saudi-arabian', label: 'Saudi Arabian', region: 'SA' },
  'Iraqi': { slug: 'iraqi', label: 'Iraqi', region: 'IQ' },
  'Rest Eastern European': { slug: 'eastern-european', label: 'Eastern European', region: null },
  'Nepalese': { slug: 'nepalese', label: 'Nepalese', region: 'NP' },
  'Cambodian': { slug: 'cambodian', label: 'Cambodian', region: 'KH' },
  'Venezuelan': { slug: 'venezuelan', label: 'Venezuelan', region: 'VE' },
  'Mongolian': { slug: 'mongolian', label: 'Mongolian', region: 'MN' },
  'Palestinian': { slug: 'palestinian', label: 'Palestinian', region: 'PS' },
  'Laotian': { slug: 'laotian', label: 'Laotian', region: 'LA' },
  'Guatemalan': { slug: 'guatemalan', label: 'Guatemalan', region: 'GT' },
  'Costa Rican': { slug: 'costa-rican', label: 'Costa Rican', region: 'CR' },
  'Jamaican': { slug: 'jamaican', label: 'Jamaican', region: 'JM' },
  'Libyan': { slug: 'libyan', label: 'Libyan', region: 'LY' },
  'Ecuadorean': { slug: 'ecuadorean', label: 'Ecuadorean', region: 'EC' },
  'Israeli': { slug: 'israeli', label: 'Israeli', region: 'IL' },
  'Somalian': { slug: 'somalian', label: 'Somalian', region: 'SO' },
  'Sudanese': { slug: 'sudanese', label: 'Sudanese', region: 'SD' },
  'Bangladeshi': { slug: 'bangladeshi', label: 'Bangladeshi', region: 'BD' },
  'Namibian': { slug: 'namibian', label: 'Namibian', region: 'NA' },
  'Angolan': { slug: 'angolan', label: 'Angolan', region: 'AO' },
  'Icelandic': { slug: 'icelandic', label: 'Icelandic', region: 'IS' },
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
  other: 'Dish',
};

function cuisineInfo(cuisine) {
  if (CUISINE_META[cuisine]) return CUISINE_META[cuisine];
  const slug = String(cuisine || 'other').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'other';
  return { slug, label: cuisine || 'Other', region: null };
}

function cleanDisplay(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function dishToPackFood(dish, cuisineLabel, usedIds) {
  const nut = dish.nutrition;
  const ps = nut?.per_serving;
  if (!ps || !Number.isFinite(ps.kcal) || !Number.isFinite(ps.protein_g) || !Number.isFinite(ps.carbs_g) || !Number.isFinite(ps.fat_g)) {
    return null;
  }

  let id = dish.rep_id;
  if (!id || usedIds.has(id)) {
    const h = createHash('sha256').update(`${dish.cuisine}|${dish.canonical_key}|${dish.rep_id}`).digest('hex').slice(0, 12);
    id = `world:${h}`;
  }
  usedIds.add(id);

  const name = cleanDisplay(dish.canonical_name);
  if (!name) return null;

  const seenAlias = new Set([key(name)]);
  const aliases = [];
  for (const cand of (dish.aliases || [])) {
    const a = cleanDisplay(cand);
    const ak = key(a);
    if (a && ak && !seenAlias.has(ak) && a.length <= 120) {
      seenAlias.add(ak);
      aliases.push({ alias: a, lang: null });
      if (aliases.length >= 10) break;
    }
  }

  const servingG = Number.isFinite(nut.serving_g) && nut.serving_g > 0 ? Math.round(nut.serving_g * 10) / 10 : null;
  const units = servingG ? [{ label: '1 serving', grams: servingG, ml: null }] : [];
  const catBase = CATEGORY_LABELS[dish.dish_category] || 'Dish';

  return {
    id,
    name,
    brand: null,
    category: `${cuisineLabel} · ${catBase}`,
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
}

async function main() {
  const { values } = parseArgs({
    options: {
      catalog: { type: 'string', default: DEFAULT_CATALOG },
      outDir: { type: 'string', default: DEFAULT_OUT_DIR },
      version: { type: 'string', default: '2026.1-world-11nut' },
    },
  });

  const outDir = resolve(values.outDir);
  await mkdir(outDir, { recursive: true });

  // Group verified dishes by cuisine
  const byCuisine = new Map();
  let totalLoaded = 0;
  const rl = createInterface({ input: createReadStream(resolve(values.catalog)).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const dish = JSON.parse(line);
    totalLoaded++;
    const cui = dish.cuisine || 'Other';
    if (!byCuisine.has(cui)) byCuisine.set(cui, []);
    byCuisine.get(cui).push(dish);
  }
  console.log(`Loaded ${totalLoaded} verified dishes across ${byCuisine.size} cuisines. Building per-cuisine octpacks...`);

  const sortedCuisines = [...byCuisine.entries()].sort((a, b) => b[1].length - a[1].length);
  const manifestEntries = [];
  let totalPackedFoods = 0;
  let totalBytes = 0;
  let invalidPacks = 0;

  for (const [cuisine, dishes] of sortedCuisines) {
    const info = cuisineInfo(cuisine);
    const usedIds = new Set();
    const foods = [];
    for (const d of dishes) {
      const f = dishToPackFood(d, info.label, usedIds);
      if (f) foods.push(f);
    }
    if (!foods.length) continue;

    // Sort cleanly by name for deterministic SQLite output
    foods.sort((a, b) => a.name.localeCompare(b.name));

    const packId = `world-${info.slug}`;
    const filename = `${info.slug}.octpack.sqlite`;
    const packPath = join(outDir, filename);

    const dataset = {
      meta: {
        pack_id: packId,
        name: `${info.label} Dishes (RecipeDB 11-Nutrient Pack)`,
        version: values.version,
        kind: 'regional',
        region: info.region,
        license: 'Local research build. Underlying source terms apply (RecipeDB CC BY-NC-SA 3.0, USDA SR Legacy, IFCT 2017).',
        attribution_text: `Recipes sourced from RecipeDB (Batra et al., IIIT-Delhi, CC BY-NC-SA 3.0). All 11 nutrients calculated strictly from quantified ingredients using USDA FoodData Central SR Legacy and IFCT 2017 reference profiles.`,
        attribution_url: 'https://cosylab.iiitd.edu.in/recipedb/',
      },
      foods,
      warnings: [],
    };

    await buildPack(dataset, packPath, { overwrite: true });
    const report = validatePack(packPath);
    if (!report.valid) {
      invalidPacks++;
      console.error(`INVALID PACK ${filename}:`, report.errors);
    }

    const sizeBytes = statSync(packPath).size;
    totalBytes += sizeBytes;
    totalPackedFoods += foods.length;

    const avgKcal = Math.round((foods.reduce((s, f) => s + f.kcal, 0) / foods.length) * 10) / 10;
    const withServing = foods.filter(f => f.serving_g > 0);
    const avgServingG = withServing.length
      ? Math.round((withServing.reduce((s, f) => s + f.serving_g, 0) / withServing.length) * 10) / 10
      : null;

    manifestEntries.push({
      cuisine,
      label: info.label,
      slug: info.slug,
      pack_id: packId,
      region: info.region,
      file: filename,
      valid: report.valid,
      food_count: foods.length,
      file_size_kb: Math.round(sizeBytes / 1024),
      avg_kcal: avgKcal,
      avg_serving_g: avgServingG,
      coverage_pct: Object.fromEntries(
        Object.entries(report.coverage).map(([k, v]) => [k, Math.round(v.percent * 10) / 10]),
      ),
    });
  }

  const manifest = {
    created_at: new Date().toISOString(),
    version: values.version,
    total_cuisines: manifestEntries.length,
    total_foods: totalPackedFoods,
    total_size_mb: +(totalBytes / (1024 * 1024)).toFixed(2),
    all_valid: invalidPacks === 0,
    invalid_packs: invalidPacks,
    packs: manifestEntries,
  };
  const manifestPath = join(outDir, 'world_packs_manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));

  console.log('\n=== WORLD PER-CUISINE OCTPACK BUILD REPORT ===');
  console.log({
    total_cuisines: manifest.total_cuisines,
    total_foods: manifest.total_foods,
    total_size_mb: manifest.total_size_mb,
    all_valid: manifest.all_valid,
    outDir,
    manifestPath,
  });
  console.log('\nTOP 25 CUISINE PACKS:');
  for (const p of manifestEntries.slice(0, 25)) {
    console.log(
      `  ${p.file.padEnd(28)} | ${String(p.food_count).padStart(5)} dishes | ${String(p.file_size_kb).padStart(5)} KB | avg=${String(p.avg_kcal).padStart(5)} kcal (${p.avg_serving_g}g) | fib=${p.coverage_pct.fiber_g}% sug=${p.coverage_pct.sugar_g}% na=${p.coverage_pct.sodium_mg}% | valid=${p.valid}`
    );
  }
  console.log(`\n...plus ${Math.max(0, manifestEntries.length - 25)} more cuisine packs (all recorded in world_packs_manifest.json).`);
}

if (import.meta.main) {
  main().catch(err => { console.error(err); process.exitCode = 1; });
}
