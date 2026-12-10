import { statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { buildPack } from '../../pack-builder/src/builder.ts';
import { normalizeExactKey } from '../../pack-builder/src/vocab.ts';

export const DEFAULT_BROAD_PACK_VERSION = '2026.4-v2';

/**
 * 7 broad regional cuisine packs covering all 75 RecipeDB world cuisines
 * (plus curated Indian dishes + IFCT 2017 base ingredients inside South Asian).
 */
export const BROAD_REGIONAL_PACKS = [
  {
    packId: 'south-asian',
    name: 'Indian & South Asian',
    region: 'IN',
    includesIndiaCurated: true,
    cuisines: ['Indian', 'Pakistani', 'Nepalese', 'Bangladeshi'],
    descriptionSummary: 'Curated Indian dishes, IFCT 2017 base ingredients, plus Pakistani, Nepalese & Bangladeshi cuisines',
  },
  {
    packId: 'east-southeast-asian',
    name: 'East & Southeast Asian',
    region: null,
    includesIndiaCurated: false,
    cuisines: [
      'Chinese',
      'Thai',
      'Japanese',
      'Vietnamese',
      'Korean',
      'Filipino',
      'Indonesian',
      'Malaysian',
      'Cambodian',
      'Mongolian',
      'Laotian',
    ],
    descriptionSummary: 'Chinese, Japanese, Korean, Thai, Vietnamese, Filipino, Indonesian, Malaysian, Cambodian, Mongolian & Laotian dishes',
  },
  {
    packId: 'european',
    name: 'European',
    region: null,
    includesIndiaCurated: false,
    cuisines: [
      'Italian',
      'French',
      'Greek',
      'English',
      'German',
      'Irish',
      'Spanish',
      'Swedish',
      'Swiss',
      'Scottish',
      'Russian',
      'Polish',
      'Portuguese',
      'Dutch',
      'Hungarian',
      'Danish',
      'Norwegian',
      'Austrian',
      'Belgian',
      'Czech',
      'Welsh',
      'Finnish',
      'British (UK)',
      'Eastern European',
      'Icelandic',
    ],
    descriptionSummary: 'Italian, French, Greek, Spanish, British, Irish, German, Nordic, Central & Eastern European dishes',
  },
  {
    packId: 'north-american-oceania',
    name: 'North American & Oceania',
    region: null,
    includesIndiaCurated: false,
    cuisines: ['Canadian', 'American', 'Australian', 'New Zealander'],
    descriptionSummary: 'American, Canadian, Australian & New Zealander dishes',
  },
  {
    packId: 'latin-american-caribbean',
    name: 'Latin American & Caribbean',
    region: null,
    includesIndiaCurated: false,
    cuisines: [
      'Mexican',
      'Argentine',
      'Caribbean',
      'Cuban',
      'Brazilian',
      'Honduran',
      'Peruvian',
      'Puerto Rican',
      'Chilean',
      'Colombian',
      'Jamaican',
      'Venezuelan',
      'Guatemalan',
      'Costa Rican',
      'Ecuadorean',
    ],
    descriptionSummary: 'Mexican, Argentine, Caribbean, Cuban, Brazilian, Peruvian & Central/South American dishes',
  },
  {
    packId: 'middle-eastern-north-african',
    name: 'Middle Eastern & North African',
    region: null,
    includesIndiaCurated: false,
    cuisines: [
      'Middle Eastern',
      'Moroccan',
      'Turkish',
      'Lebanese',
      'Egyptian',
      'Iraqi',
      'Palestinian',
      'Saudi Arabian',
      'Libyan',
      'Israeli',
    ],
    descriptionSummary: 'Middle Eastern, Moroccan, Turkish, Lebanese, Egyptian, Iraqi, Palestinian, Saudi, Libyan & Israeli dishes',
  },
  {
    packId: 'sub-saharan-african',
    name: 'Sub-Saharan African',
    region: null,
    includesIndiaCurated: false,
    cuisines: ['Nigerian', 'Ethiopian', 'Sudanese', 'Somalian', 'Angolan', 'Namibian'],
    descriptionSummary: 'Nigerian, Ethiopian, Sudanese, Somalian, Angolan & Namibian dishes',
  },
];

export const CUISINE_TO_REGION_PACK_ID = (() => {
  const map = new Map();
  for (const pack of BROAD_REGIONAL_PACKS) {
    for (const cuisine of pack.cuisines) {
      if (map.has(cuisine)) {
        throw new Error(`Duplicate cuisine assignment in BROAD_REGIONAL_PACKS: ${cuisine}`);
      }
      map.set(cuisine, pack.packId);
    }
  }
  return map;
})();

export function extractCuisineFromCategory(category) {
  if (typeof category !== 'string') return '';
  const sep = category.indexOf(' · ');
  return (sep >= 0 ? category.slice(0, sep) : category).trim();
}

function cloneFood(food) {
  return {
    ...food,
    aliases: (food.aliases ?? []).map(a => ({ alias: a.alias, lang: a.lang ?? null })),
    units: (food.units ?? []).map(u => ({ label: u.label, grams: u.grams ?? null, ml: u.ml ?? null })),
    barcodes: (food.barcodes ?? []).map(b => ({ raw_code: b.raw_code, symbology: b.symbology })),
  };
}

function mergeAliasesInto(target, incomingAliases) {
  if (!incomingAliases || incomingAliases.length === 0) return 0;
  const seen = new Set([
    normalizeExactKey(target.name),
    ...target.aliases.map(a => normalizeExactKey(a.alias)),
  ]);
  let added = 0;
  for (const entry of incomingAliases) {
    const key = normalizeExactKey(entry.alias);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    target.aliases.push({ alias: entry.alias, lang: entry.lang ?? null });
    added++;
  }
  return added;
}

/**
 * Merge curated Indian foods (dishes + IFCT 2017 base ingredients) with RecipeDB South Asian foods.
 * - Keeps all curated Indian records first.
 * - Drops any RecipeDB record whose ID already exists in curated India (merging unique aliases).
 * - Drops RecipeDB `Indian` records whose normalized display name already exists in curated India
 *   (avoiding duplicate "Dal", "Naan", "Dosa", etc. search clutter while preserving unique aliases).
 * - Retains non-Indian South Asian cuisines (Pakistani, Nepalese, Bangladeshi) unless exact ID collides.
 */
export function mergeSouthAsianFoods(indiaCuratedFoods, worldSouthAsianFoods) {
  const merged = indiaCuratedFoods.map(cloneFood);
  const byId = new Map();
  const curatedByNameNorm = new Map();

  for (const food of merged) {
    byId.set(food.id, food);
    const nameKey = normalizeExactKey(food.name);
    if (nameKey && !curatedByNameNorm.has(nameKey)) {
      curatedByNameNorm.set(nameKey, food);
    }
  }

  let addedFromWorld = 0;
  let skippedById = 0;
  let skippedByNameNorm = 0;
  let mergedAliases = 0;

  for (const rawFood of worldSouthAsianFoods) {
    const existingById = byId.get(rawFood.id);
    if (existingById) {
      skippedById++;
      mergedAliases += mergeAliasesInto(existingById, rawFood.aliases);
      continue;
    }

    const cuisine = extractCuisineFromCategory(rawFood.category);
    if (cuisine === 'Indian') {
      const nameKey = normalizeExactKey(rawFood.name);
      const existingByName = nameKey ? curatedByNameNorm.get(nameKey) : undefined;
      if (existingByName) {
        skippedByNameNorm++;
        mergedAliases += mergeAliasesInto(existingByName, rawFood.aliases);
        continue;
      }
    }

    const copy = cloneFood(rawFood);
    merged.push(copy);
    byId.set(copy.id, copy);
    addedFromWorld++;
  }

  return {
    foods: merged,
    stats: {
      curatedCount: indiaCuratedFoods.length,
      worldInputCount: worldSouthAsianFoods.length,
      addedFromWorld,
      skippedById,
      skippedByNameNorm,
      mergedAliases,
      totalCount: merged.length,
    },
  };
}

/** Read a validated `.octpack.sqlite` file into `{ meta, foods }` suitable for `buildPack`. */
export function readPackDataset(packPath) {
  const db = new DatabaseSync(resolve(packPath), { readOnly: true });
  try {
    const meta = db.prepare(
      'SELECT pack_id,name,version,kind,region,license,attribution_text,attribution_url,schema_version,built_at,food_count FROM pack_meta LIMIT 1',
    ).get();
    if (!meta) throw new Error(`Missing pack_meta in ${packPath}`);

    const aliasesByFood = new Map();
    for (const row of db.prepare('SELECT food_id, alias, lang FROM food_aliases ORDER BY id').iterate()) {
      let list = aliasesByFood.get(row.food_id);
      if (!list) {
        list = [];
        aliasesByFood.set(row.food_id, list);
      }
      list.push({ alias: String(row.alias), lang: typeof row.lang === 'string' ? row.lang : null });
    }

    const unitsByFood = new Map();
    for (const row of db.prepare('SELECT food_id, label, grams, ml FROM food_units ORDER BY id').iterate()) {
      let list = unitsByFood.get(row.food_id);
      if (!list) {
        list = [];
        unitsByFood.set(row.food_id, list);
      }
      list.push({
        label: String(row.label),
        grams: typeof row.grams === 'number' ? row.grams : null,
        ml: typeof row.ml === 'number' ? row.ml : null,
      });
    }

    const barcodesByFood = new Map();
    for (const row of db.prepare('SELECT food_id, raw_code, symbology FROM food_barcodes ORDER BY id').iterate()) {
      let list = barcodesByFood.get(row.food_id);
      if (!list) {
        list = [];
        barcodesByFood.set(row.food_id, list);
      }
      list.push({ raw_code: String(row.raw_code), symbology: String(row.symbology) });
    }

    const foods = [];
    for (const row of db.prepare('SELECT * FROM foods ORDER BY rowid').iterate()) {
      const id = String(row.id);
      foods.push({
        id,
        name: String(row.name),
        brand: typeof row.brand === 'string' ? row.brand : null,
        category: typeof row.category === 'string' ? row.category : null,
        prep_state: String(row.prep_state),
        basis: String(row.basis),
        serving_g: typeof row.serving_g === 'number' ? row.serving_g : null,
        serving_ml: typeof row.serving_ml === 'number' ? row.serving_ml : null,
        kcal: Number(row.kcal),
        protein_g: Number(row.protein_g),
        carbs_g: Number(row.carbs_g),
        fat_g: Number(row.fat_g),
        fiber_g: typeof row.fiber_g === 'number' ? row.fiber_g : null,
        sugar_g: typeof row.sugar_g === 'number' ? row.sugar_g : null,
        sat_fat_g: typeof row.sat_fat_g === 'number' ? row.sat_fat_g : null,
        sodium_mg: typeof row.sodium_mg === 'number' ? row.sodium_mg : null,
        calcium_mg: typeof row.calcium_mg === 'number' ? row.calcium_mg : null,
        iron_mg: typeof row.iron_mg === 'number' ? row.iron_mg : null,
        potassium_mg: typeof row.potassium_mg === 'number' ? row.potassium_mg : null,
        quality_score: typeof row.quality_score === 'number' ? row.quality_score : null,
        aliases: aliasesByFood.get(id) ?? [],
        units: unitsByFood.get(id) ?? [],
        barcodes: barcodesByFood.get(id) ?? [],
      });
    }

    return { meta, foods };
  } finally {
    db.close();
  }
}

/**
 * Partition world-dishes rows into the 7 broad regional buckets.
 * Throws if any row's cuisine is not mapped so nothing is ever silently dropped.
 */
export function partitionWorldFoodsByBroadRegion(worldFoods) {
  const buckets = new Map(BROAD_REGIONAL_PACKS.map(p => [p.packId, []]));
  const unmapped = new Set();

  for (const food of worldFoods) {
    const cuisine = extractCuisineFromCategory(food.category);
    const packId = CUISINE_TO_REGION_PACK_ID.get(cuisine);
    if (!packId) {
      unmapped.add(cuisine || `<empty:${food.id}>`);
      continue;
    }
    buckets.get(packId).push(food);
  }

  if (unmapped.size > 0) {
    throw new Error(`Unmapped cuisines in world pack: ${[...unmapped].sort().join(', ')}`);
  }
  return buckets;
}

/**
 * Build all 9 consolidated Schema v2 `.octpack.sqlite` packs:
 * - 1 All-in-One pack (`all-in-one.octpack.sqlite`) combining all 7 broad regional packs + Indian Restaurants
 * - 7 broad regional cuisine packs (`south-asian`, `east-southeast-asian`, `european`,
 *   `north-american-oceania`, `latin-american-caribbean`, `middle-eastern-north-african`, `sub-saharan-african`)
 * - 1 Indian Restaurants pack (`indian-restaurants.octpack.sqlite`)
 */
export async function buildConsolidatedPacks(options) {
  const {
    indiaPackPath,
    restaurantsPackPath,
    worldPackPath,
    outDir,
    version = DEFAULT_BROAD_PACK_VERSION,
    builtAt = new Date().toISOString(),
    log = console.log,
  } = options;

  const resolvedOut = resolve(outDir);
  await mkdir(resolvedOut, { recursive: true });

  log(`Reading source packs...\n  india: ${resolve(indiaPackPath)}\n  restaurants: ${resolve(restaurantsPackPath)}\n  world: ${resolve(worldPackPath)}`);
  const indiaSrc = readPackDataset(indiaPackPath);
  const restSrc = readPackDataset(restaurantsPackPath);
  const worldSrc = readPackDataset(worldPackPath);

  const worldBuckets = partitionWorldFoodsByBroadRegion(worldSrc.foods);

  const summary = [];
  const allInOneFoods = [];
  const allInOneSeenIds = new Set();

  const appendToAllInOne = (foods, sourceLabel) => {
    for (const food of foods) {
      if (allInOneSeenIds.has(food.id)) {
        throw new Error(`Unexpected duplicate food ID "${food.id}" while assembling all-in-one from ${sourceLabel}`);
      }
      allInOneSeenIds.add(food.id);
      allInOneFoods.push(cloneFood(food));
    }
  };

  // 1. Build the 7 broad regional packs
  for (const def of BROAD_REGIONAL_PACKS) {
    const worldFoods = worldBuckets.get(def.packId) ?? [];
    let foods;
    let extraStats = null;
    let license;
    let attributionText;
    let attributionUrl;

    if (def.includesIndiaCurated) {
      const merged = mergeSouthAsianFoods(indiaSrc.foods, worldFoods);
      foods = merged.foods;
      extraStats = merged.stats;
      license = 'Local research build. Underlying source terms apply (IFCT 2017, USDA SR Legacy, IndicRecipeNutri CC BY-NC-SA 4.0, RecipeDB CC BY-NC-SA 3.0).';
      attributionText = `${foods.length.toLocaleString('en-US')} foods combining curated Indian dishes (IndicRecipeNutri, CC BY-NC-SA 4.0), 542 IFCT 2017 base ingredients (Longvah et al., ICMR-NIN), and South Asian dishes (Indian, Pakistani, Nepalese, Bangladeshi) from RecipeDB (Batra et al., IIIT-Delhi, CC BY-NC-SA 3.0). Nutrients calculated deterministically using IFCT 2017 and USDA FoodData Central SR Legacy.`;
      attributionUrl = 'https://www.nin.res.in/ebooks/IFCT2017.pdf';
    } else {
      foods = worldFoods.map(cloneFood);
      license = 'Local research build. Underlying source terms apply (RecipeDB CC BY-NC-SA 3.0, USDA SR Legacy, IFCT 2017).';
      attributionText = `${foods.length.toLocaleString('en-US')} dishes across ${def.cuisines.length} ${def.name} cuisines (${def.cuisines.join(', ')}) sourced from RecipeDB (Batra et al., IIIT-Delhi, CC BY-NC-SA 3.0). All 11 nutrients calculated deterministically from quantified ingredients using USDA FoodData Central SR Legacy and IFCT 2017 reference profiles.`;
      attributionUrl = 'https://cosylab.iiitd.edu.in/recipedb/';
    }

    appendToAllInOne(foods, def.packId);

    const outPath = join(resolvedOut, `${def.packId}.octpack.sqlite`);
    log(`Building ${def.packId} (${foods.length.toLocaleString('en-US')} foods)...`);
    const result = await buildPack(
      {
        meta: {
          pack_id: def.packId,
          name: def.name,
          version,
          kind: 'regional',
          region: def.region,
          license,
          attribution_text: attributionText,
          attribution_url: attributionUrl,
        },
        foods,
        warnings: [],
      },
      outPath,
      { overwrite: true, builtAt, cleanSpamAliases: true, dedupeExactClones: false },
    );

    summary.push({
      pack_id: def.packId,
      name: def.name,
      kind: 'regional',
      file: `${def.packId}.octpack.sqlite`,
      food_count: result.report.counts.foods,
      size_bytes: statSync(outPath).size,
      cuisines: def.cuisines,
      ...(extraStats ? { merge_stats: extraStats } : {}),
    });
  }

  // 2. Build/emit Indian Restaurants pack (standalone branded pack, also included in AIO)
  const restaurantFoods = restSrc.foods.map(cloneFood);
  appendToAllInOne(restaurantFoods, 'indian-restaurants');
  const restOutPath = join(resolvedOut, 'indian-restaurants.octpack.sqlite');
  log(`Building indian-restaurants (${restaurantFoods.length.toLocaleString('en-US')} foods)...`);
  const restResult = await buildPack(
    {
      meta: {
        pack_id: 'indian-restaurants',
        name: 'Indian Restaurants',
        version: restSrc.meta.version ? `${restSrc.meta.version}` : version,
        kind: 'branded',
        region: 'IN',
        license: String(restSrc.meta.license || 'NOASSERTION'),
        attribution_text: String(restSrc.meta.attribution_text),
        attribution_url: typeof restSrc.meta.attribution_url === 'string' ? restSrc.meta.attribution_url : null,
      },
      foods: restaurantFoods,
      warnings: [],
    },
    restOutPath,
    { overwrite: true, builtAt, cleanSpamAliases: true, dedupeExactClones: false },
  );
  summary.push({
    pack_id: 'indian-restaurants',
    name: 'Indian Restaurants',
    kind: 'branded',
    file: 'indian-restaurants.octpack.sqlite',
    food_count: restResult.report.counts.foods,
    size_bytes: statSync(restOutPath).size,
  });

  // 3. Build the single All-in-One pack (all 7 broad regional packs + Indian Restaurants)
  const aioOutPath = join(resolvedOut, 'all-in-one.octpack.sqlite');
  log(`Building all-in-one (${allInOneFoods.length.toLocaleString('en-US')} foods)...`);
  const aioResult = await buildPack(
    {
      meta: {
        pack_id: 'all-in-one',
        name: 'All-in-One (World + India)',
        version,
        kind: 'reference',
        region: null,
        license: 'Local research build. Underlying source terms apply (IFCT 2017, USDA SR Legacy, IndicRecipeNutri CC BY-NC-SA 4.0, RecipeDB CC BY-NC-SA 3.0, restaurant nutrition guides).',
        attribution_text: `${allInOneFoods.length.toLocaleString('en-US')} foods combining all 7 broad world cuisine regions (75 cuisines from RecipeDB, Batra et al., IIIT-Delhi, CC BY-NC-SA 3.0), curated Indian dishes (IndicRecipeNutri, CC BY-NC-SA 4.0), 542 IFCT 2017 base ingredients (Longvah et al., ICMR-NIN), and ${restaurantFoods.length.toLocaleString('en-US')} Indian restaurant menu items with deterministic USDA SR Legacy & IFCT 2017 nutrition profiles.`,
        attribution_url: 'https://cosylab.iiitd.edu.in/recipedb/',
      },
      foods: allInOneFoods,
      warnings: [],
    },
    aioOutPath,
    { overwrite: true, builtAt, cleanSpamAliases: true, dedupeExactClones: false },
  );
  summary.unshift({
    pack_id: 'all-in-one',
    name: 'All-in-One (World + India)',
    kind: 'reference',
    file: 'all-in-one.octpack.sqlite',
    food_count: aioResult.report.counts.foods,
    size_bytes: statSync(aioOutPath).size,
  });

  const manifestPath = join(resolvedOut, 'broad-packs-manifest.json');
  await writeFile(manifestPath, `${JSON.stringify({ built_at: builtAt, version, packs: summary }, null, 2)}\n`, 'utf8');
  return { outDir: resolvedOut, manifestPath, packs: summary };
}

async function main() {
  const { values } = parseArgs({
    options: {
      india: { type: 'string', default: 'assets/packs/india-curated.octpack.sqlite' },
      restaurants: { type: 'string', default: 'assets/packs/indian-restaurants.octpack.sqlite' },
      world: { type: 'string', default: 'assets/packs/world-dishes.octpack.sqlite' },
      outDir: { type: 'string', default: 'dist/broad-packs' },
      version: { type: 'string', default: DEFAULT_BROAD_PACK_VERSION },
    },
  });

  const result = await buildConsolidatedPacks({
    indiaPackPath: values.india,
    restaurantsPackPath: values.restaurants,
    worldPackPath: values.world,
    outDir: values.outDir,
    version: values.version,
  });

  console.log('\nBuilt consolidated packs:');
  for (const p of result.packs) {
    const mb = (p.size_bytes / (1024 * 1024)).toFixed(2).padStart(6);
    console.log(`  ${p.pack_id.padEnd(30)} ${String(p.food_count).padStart(7)} foods  ${mb} MB  (${p.name})`);
  }
  console.log(`Manifest: ${result.manifestPath}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch(error => {
    console.error(error);
    process.exit(1);
  });
}
