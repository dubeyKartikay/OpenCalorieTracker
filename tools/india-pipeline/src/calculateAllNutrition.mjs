import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { createGunzip, createGzip } from 'node:zlib';
import { readConfig } from './config.mjs';
import { NUTRIENTS } from './sources.mjs';
import {
  cleanText,
  loadCompleteProfiles,
  MASS_G,
  normalizeUnit,
  parseIngredientLineV2,
  resolveIngredientV2,
  VOLUME_ML,
} from './ingredientParserV2.mjs';

const DEFAULT_INPUT = 'tools/india-pipeline/dist/curated/enrich_1831/curated_ready_plus_enriched__models_deepseek-v4.1-flash__p-67b498f2.jsonl.gz';
const DEFAULT_CONFIG = 'tools/india-pipeline/dist/original100-fallback/inputs.json';
const DEFAULT_DICT = 'tools/india-pipeline/dist/curated/nutrition_v2/ingredient_dictionary_latest.json';
const DEFAULT_OUT_DIR = 'tools/india-pipeline/dist/curated/nutrition_v2';
const DEFAULT_ORACLE_DB = 'tools/india-pipeline/dist/pilot-quality-final/india-build.sqlite';

// Dry grain/legume IDs that absorb water when cooked in curries/rice/dals
const DRY_GRAIN_IDS = new Set([
  'fdc:168877', 'fdc:169703', 'fdc:169758', 'fdc:169736', 'fdc:169731', 'fdc:173904', 'fdc:169717',
  'ifct:A001', 'ifct:A002', 'ifct:A003', 'ifct:A004', 'ifct:A005', 'ifct:A006', 'ifct:A009',
  'ifct:A010', 'ifct:A011', 'ifct:A013', 'ifct:A014', 'ifct:A015', 'ifct:A016', 'ifct:A017',
  'ifct:A020', 'ifct:A021', 'ifct:A022', 'ifct:A023', 'ifct:A024',
]);
const FLOUR_IDS = new Set([
  'ifct:A018', 'ifct:A019', 'fdc:169761', 'fdc:168895', 'fdc:169714', 'fdc:174288', 'fdc:168933',
  'fdc:169698', 'ifct:A010', 'ifct:A005', 'ifct:A003', 'ifct:A006',
]);
const DRY_PULSE_IDS = new Set([
  'fdc:173756', 'fdc:174256', 'fdc:174275',
  ...Array.from({ length: 25 }, (_, i) => `ifct:B${String(i + 1).padStart(3, '0')}`),
]);
const OIL_FAT_IDS = new Set([
  'fdc:172336', 'fdc:171013', 'fdc:171017', 'fdc:171410', 'fdc:172337', 'fdc:171412',
  'fdc:171016', 'fdc:171413', 'fdc:171029', 'fdc:171411', 'fdc:173412', 'fdc:173430',
  'fdc:173410', 'ifct:T014',
]);

// Category-aware plausible per-serving kcal bounds (covers both India & global categories)
const CATEGORY_KCAL_BOUNDS = {
  chutney_pickle: [5, 450],
  sauce_condiment: [5, 500],
  raita_salad: [10, 550],
  salad: [15, 750],
  beverage: [8, 700],
  soup_rasam: [15, 650],
  soup: [20, 850],
  flatbread: [35, 950],
  bread_baked: [30, 900],
  snack: [25, 1000],
  appetizer_snack: [20, 950],
  sweet: [30, 1050],
  dessert_sweet: [25, 1100],
  breakfast: [35, 1050],
  sabzi: [25, 950],
  side_dish: [20, 900],
  dal: [40, 950],
  curry: [40, 1200],
  curry_stew: [40, 1250],
  rice: [50, 1200],
  rice_grain: [40, 1200],
  pasta_noodle: [50, 1250],
  main_dish: [40, 1300],
  other: [15, 1200],
};

function parseExplicitWaterGrams(raw) {
  const s = cleanText(raw);
  const m = /^(\d+(?:\s+\d+\s*\/\s*\d+|\s*\/\s*\d+|\.\d+)?)\s*(cups?|ml|mls|l|ltr|liters?|litres?|tbsp|tsp|g|gm|gms|grams?|glasses?|bowls?|katori)\b/i.exec(s);
  if (!m) return 0;
  let q = 0;
  const mixed = m[1].match(/^(?:(\d+)\s+)?(\d+)\s*\/\s*(\d+)$/);
  q = mixed ? Number(mixed[1] ?? 0) + Number(mixed[2]) / Number(mixed[3]) : Number(m[1]);
  if (!(q > 0)) return 0;
  const u = normalizeUnit(m[2]);
  if (MASS_G[u]) return q * MASS_G[u];
  if (VOLUME_ML[u]) return q * VOLUME_ML[u];
  return 0;
}

function roundNutrient(name, val) {
  if (!Number.isFinite(val)) return null;
  if (val < 0) return 0;
  if (name === 'kcal' || name === 'sodium_mg' || name === 'calcium_mg' || name === 'potassium_mg') {
    return Math.round(val * 10) / 10;
  }
  return Math.round(val * 100) / 100;
}

/**
 * Deterministically computes all 11 nutrients (per_serving and per_100g) from a dish's
 * quantified ingredient list using IFCT 2017 + USDA SR Legacy profiles + DeepSeek dictionary.
 */
export function calculateDishNutrition(dish, ctx, externalDict) {
  const rawLines = Array.isArray(dish.ingredients) ? dish.ingredients : [];
  const servings = Number(dish.servings);
  const validServings = Number.isFinite(servings) && servings > 0 ? servings : null;
  const cookingMethod = dish.cooking_method || 'unknown';
  const dishCategory = dish.dish_category || 'other';

  const resolvedItems = [];
  const unresolvedItems = [];
  const cookingMediums = [];
  const assumptions = [];
  let unmeasuredSalt = false;
  let ignoredCount = 0;
  let explicitWaterGrams = 0;
  let hasExtraDeepFry = false;

  for (const raw of rawLines) {
    const res = resolveIngredientV2(raw, ctx, externalDict, { cuisine: dish.cuisine });
    if (res.ignored) {
      ignoredCount++;
      if (res.unmeasuredSalt) unmeasuredSalt = true;
      if (res.ignored === 'Plain water or ice') {
        explicitWaterGrams += parseExplicitWaterGrams(raw);
      }
      continue;
    }
    if (res.cookingMedium) {
      cookingMediums.push(res);
      continue;
    }
    if (res.id && !res.issue && res.grams > 0) {
      if (res.extraDeepFry) hasExtraDeepFry = true;
      resolvedItems.push({ raw, ...res });
    } else {
      unresolvedItems.push({ raw, ...res });
    }
  }

  // Compute explicit oil/fat already present in quantified ingredients
  let explicitFatGrams = 0;
  let solidFoodGrams = 0;
  let totalRawIngredientGrams = 0;
  for (const it of resolvedItems) {
    totalRawIngredientGrams += it.grams;
    if (OIL_FAT_IDS.has(it.id)) {
      explicitFatGrams += it.grams;
    } else {
      const p = ctx.profiles.get(it.id);
      const isLiquid = p && /\b(?:milk|water|juice|broth|stock|vinegar|buttermilk|tea|coffee|coconut water)\b/i.test(p.name) && !/powder|condensed|dry|solid/i.test(p.name);
      if (!isLiquid) solidFoodGrams += it.grams;
    }
  }

  // Model unquantified cooking medium oil absorption transparently
  if (validServings && (cookingMediums.length > 0 || hasExtraDeepFry)) {
    const hasDeepMedium = hasExtraDeepFry || cookingMediums.some(m => m.mediumKind === 'deep_fry') || (cookingMethod === 'deep_fried' && cookingMediums.length > 0);
    const hasShallowMedium = !hasDeepMedium && (cookingMediums.some(m => m.mediumKind === 'shallow_fry') || cookingMethod === 'shallow_fried');
    const fatProfileId = cookingMediums[0]?.profileId || 'fdc:172336';
    const explicitFatPerServing = explicitFatGrams / validServings;

    let addedOilTotal = 0;
    let reason = '';
    if (hasDeepMedium && solidFoodGrams > 0) {
      // Evidence-based deep-frying oil absorption (~10.5% of solid/batter mass, bounded 4-22g per serving)
      const perServingSolid = solidFoodGrams / validServings;
      const perServingAbsorb = Math.min(22, Math.max(4, perServingSolid * 0.105));
      addedOilTotal = perServingAbsorb * validServings;
      reason = `Deep-frying oil absorption estimated at ${perServingAbsorb.toFixed(1)} g/serving (~10.5% of solid food weight)`;
    } else if (hasShallowMedium && explicitFatPerServing < 4 && solidFoodGrams > 0) {
      const perServingSolid = solidFoodGrams / validServings;
      const perServingAbsorb = Math.min(12, Math.max(3, perServingSolid * 0.055));
      addedOilTotal = perServingAbsorb * validServings;
      reason = `Shallow-frying oil absorption estimated at ${perServingAbsorb.toFixed(1)} g/serving (~5.5% of solid food weight)`;
    } else if (!hasDeepMedium && !hasShallowMedium && explicitFatPerServing < 3 && cookingMediums.length > 0) {
      // Unquantified oil/ghee for greasing/roasting/tempering when no explicit oil was given
      const perServingGrease = cookingMethod === 'griddle_tawa' ? 3.5 : 4.0;
      addedOilTotal = perServingGrease * validServings;
      reason = `Unquantified cooking/greasing fat estimated at ${perServingGrease.toFixed(1)} g/serving`;
    }

    if (addedOilTotal > 0) {
      resolvedItems.push({
        raw: '[modeled cooking medium]',
        id: fatProfileId,
        grams: addedOilTotal,
        method: 'modeled_oil_absorption',
        source: 'modeled',
      });
      assumptions.push(reason);
    }
  }

  // Sum all 11 nutrients deterministically across resolved ingredients
  const totalNut = Object.fromEntries(NUTRIENTS.map(n => [n, 0]));
  const nutMassCov = Object.fromEntries(NUTRIENTS.map(n => [n, 0]));
  let totalResolvedGrams = 0;

  for (const it of resolvedItems) {
    const p = ctx.profiles.get(it.id);
    if (!p) continue;
    totalResolvedGrams += it.grams;
    for (const nut of NUTRIENTS) {
      const v = p.values[nut];
      if (Number.isFinite(v)) {
        totalNut[nut] += (v * it.grams) / 100;
        nutMassCov[nut] += it.grams;
      }
    }
  }

  // Estimate cooked dish yield weight (grams) for serving_g and per_100g
  let totalCookedGrams = 0;
  for (const it of resolvedItems) {
    const g = it.grams;
    if (DRY_GRAIN_IDS.has(it.id) && !FLOUR_IDS.has(it.id)) {
      const mult = (cookingMethod === 'deep_fried' || dishCategory === 'snack') ? 1.25 : 2.4;
      totalCookedGrams += g * mult;
    } else if (FLOUR_IDS.has(it.id)) {
      const mult = dishCategory === 'flatbread' ? 1.45
        : (cookingMethod === 'steamed' || cookingMethod === 'griddle_tawa') ? 1.75
        : (cookingMethod === 'deep_fried' || cookingMethod === 'baked_roasted') ? 1.25
        : 1.4;
      totalCookedGrams += g * mult;
    } else if (DRY_PULSE_IDS.has(it.id)) {
      const mult = (cookingMethod === 'deep_fried' || dishCategory === 'snack') ? 1.55 : 2.3;
      totalCookedGrams += g * mult;
    } else if (OIL_FAT_IDS.has(it.id)) {
      totalCookedGrams += g;
    } else {
      const ret = cookingMethod === 'raw_or_blended' ? 1.0
        : cookingMethod === 'deep_fried' ? 0.78
        : cookingMethod === 'baked_roasted' ? 0.85
        : cookingMethod === 'dry_sauteed' ? 0.85
        : 0.92;
      totalCookedGrams += g * ret;
    }
  }
  // Add retained explicit water (avoiding double-counting hydration of dry grains/pulses)
  if (explicitWaterGrams > 0) {
    const waterRet = (dishCategory === 'beverage' || dishCategory === 'soup_rasam') ? 0.90
      : (dishCategory === 'curry' || dishCategory === 'dal') ? 0.60
      : dishCategory === 'sweet' ? 0.45
      : 0.25;
    // Cap water contribution if dry grains/pulses already accounted for hydration
    const dryHydrationAlreadyAdded = Math.max(0, totalCookedGrams - totalResolvedGrams);
    const netAddedWater = Math.max(0, explicitWaterGrams * waterRet - dryHydrationAlreadyAdded * 0.7);
    totalCookedGrams += netAddedWater;
  }

  const perServing = {};
  const per100g = {};
  const servingGrams = (validServings && totalCookedGrams > 0)
    ? Math.round((totalCookedGrams / validServings) * 10) / 10
    : null;

  for (const nut of NUTRIENTS) {
    if (!validServings || totalResolvedGrams <= 0) {
      perServing[nut] = null;
      per100g[nut] = null;
      continue;
    }
    // Preserve scientific honesty: if salt is explicitly "to taste" (unmeasured), sodium_mg is unknown (null)
    if (nut === 'sodium_mg' && unmeasuredSalt) {
      perServing[nut] = null;
      per100g[nut] = null;
      continue;
    }
    const covRatio = nutMassCov[nut] / totalResolvedGrams;
    const isRequired = nut === 'kcal' || nut === 'protein_g' || nut === 'carbs_g' || nut === 'fat_g';
    if (!isRequired && covRatio < 0.75) {
      perServing[nut] = null;
      per100g[nut] = null;
      continue;
    }
    // Guard against inedible salt-roasting beds / salt-baking crusts (e.g. "2 cups salt for baking")
    if (nut === 'sodium_mg' && totalNut[nut] / validServings > 3500) {
      perServing[nut] = null;
      per100g[nut] = null;
      assumptions.push('Excluded implausible sodium (>3500 mg/serving, likely salt-roasting bed or unmeasured salt)');
      continue;
    }
    const valServ = totalNut[nut] / validServings;
    perServing[nut] = roundNutrient(nut, valServ);
    per100g[nut] = totalCookedGrams > 0 ? roundNutrient(nut, (totalNut[nut] * 100) / totalCookedGrams) : null;
  }

  // Ensure sugar_g and fiber_g never exceed carbs_g due to rounding across mixed IFCT/USDA rounding
  if (perServing.carbs_g !== null) {
    if (perServing.fiber_g !== null && perServing.fiber_g > perServing.carbs_g) {
      perServing.fiber_g = perServing.carbs_g;
    }
    if (perServing.sugar_g !== null && perServing.sugar_g > perServing.carbs_g) {
      perServing.sugar_g = perServing.carbs_g;
    }
  }
  if (per100g.carbs_g !== null) {
    if (per100g.fiber_g !== null && per100g.fiber_g > per100g.carbs_g) per100g.fiber_g = per100g.carbs_g;
    if (per100g.sugar_g !== null && per100g.sugar_g > per100g.carbs_g) per100g.sugar_g = per100g.carbs_g;
  }

  // Quality & Sanity Gates
  const activeLines = resolvedItems.filter(it => it.source !== 'modeled').length + unresolvedItems.length;
  const resolvedActive = resolvedItems.filter(it => it.source !== 'modeled').length;
  const lineCoverage = activeLines > 0 ? resolvedActive / activeLines : 0;

  // Estimate if unresolved items are likely caloric (not spices/herbs)
  const caloricUnresolved = unresolvedItems.filter(u =>
    !/\b(?:salt|pepper|spice|masala|powder|leaves|leaf|coriander|mint|cilantro|chilli|chili|garlic|ginger|cumin|turmeric|cardamom|cinnamon|clove|mustard|hing|asafoetida|saffron|essence|extract|color|colour|soda|yeast|vinegar|lemon|lime|water|ice|garnish)\b/i.test(u.raw || '')
  );

  const flags = [];
  if (!validServings) flags.push('missing_servings');
  if (resolvedActive === 0) flags.push('no_resolved_ingredients');
  if (lineCoverage < 0.80) flags.push('low_line_coverage');
  if (caloricUnresolved.length > 0) flags.push('caloric_ingredient_unresolved');

  const [minKcal, maxKcal] = CATEGORY_KCAL_BOUNDS[dishCategory] || [15, 1100];
  if (perServing.kcal !== null) {
    if (perServing.kcal < minKcal) flags.push('kcal_too_low');
    if (perServing.kcal > maxKcal) flags.push('kcal_too_high');
  }
  if (per100g.kcal !== null) {
    if (per100g.kcal < 4 || per100g.kcal > 780) flags.push('kcal_per_100g_implausible');
  }
  if (perServing.protein_g > 110 || perServing.carbs_g > 220 || perServing.fat_g > 95) {
    flags.push('macro_outlier');
  }
  if (validServings && (validServings > 100 || (validServings === 1 && perServing.kcal > 950 && resolvedActive >= 4))) {
    flags.push('servings_outlier');
  }

  // Transparent quality score [0.0, 1.0]
  const exactMassOrUsdaCount = resolvedItems.filter(it => ['mass', 'usda_vol', 'usda_count', 'dict_cup', 'dict_tbsp', 'dict_tsp', 'dict_piece', 'curated_density', 'curated_unit', 'curated_size'].includes(it.method)).length;
  const precisionRatio = resolvedItems.length > 0 ? exactMassOrUsdaCount / resolvedItems.length : 0;
  let qualityScore = 0.55 * lineCoverage + 0.30 * precisionRatio + (unmeasuredSalt ? 0.08 : 0.15);
  if (flags.length > 0) qualityScore *= Math.max(0.3, 1 - 0.22 * flags.length);
  qualityScore = Math.round(Math.max(0, Math.min(1, qualityScore)) * 1000) / 1000;

  return {
    servings: validServings,
    serving_g: servingGrams,
    per_serving: perServing,
    per_100g: per100g,
    line_coverage: Math.round(lineCoverage * 1000) / 1000,
    active_lines: activeLines,
    resolved_lines: resolvedActive,
    unresolved_count: unresolvedItems.length,
    caloric_unresolved_count: caloricUnresolved.length,
    unmeasured_salt: unmeasuredSalt,
    flags,
    passed_clean: flags.length === 0,
    quality_score: qualityScore,
    assumptions,
    components: resolvedItems.map(it => ({
      raw: it.raw,
      id: it.id,
      grams: Math.round(it.grams * 10) / 10,
      method: it.method,
    })),
    unresolved: unresolvedItems.map(u => ({ raw: u.raw, issue: u.issue, normName: u.normName })),
  };
}

// ─── Oracle Benchmark against 43 Hand-Reviewed Ingredient-Sum Dishes ─────────

function runOracleBenchmark(oracleDbPath, ctx, externalDict) {
  if (!existsSync(oracleDbPath)) {
    console.log(`Oracle DB not found at ${oracleDbPath}, skipping benchmark.`);
    return null;
  }
  const db = new DatabaseSync(oracleDbPath, { readOnly: true });
  const rows = db.prepare(`
    SELECT r.recipe_id, v.name, r.basis, r.result
    FROM recipe_results r
    JOIN recipe_variants v ON v.id = r.recipe_id
    WHERE r.method = 'ingredient_sum'
  `).all();

  const ingStmt = db.prepare('SELECT raw FROM recipe_ingredients WHERE recipe_id = ? ORDER BY position');
  const comparisons = [];

  for (const row of rows) {
    const oracle = JSON.parse(row.result);
    if (oracle.basis !== 'per_serving' || !oracle.calculationBasis?.servings) continue;
    const rawIngs = ingStmt.all(row.recipe_id).map(r => r.raw);
    const calc = calculateDishNutrition({
      canonical_name: row.name,
      servings: oracle.calculationBasis.servings,
      ingredients: rawIngs,
      cooking_method: /\bfry|fried|pakora|samosa|vada|puri|jalebi\b/i.test(row.name) ? 'shallow_fried' : 'unknown',
      dish_category: 'other',
    }, ctx, externalDict);

    const oKcal = oracle.values?.kcal;
    const cKcal = calc.per_serving?.kcal;
    if (!Number.isFinite(oKcal) || oKcal <= 0 || !Number.isFinite(cKcal)) continue;
    const absErr = Math.abs(cKcal - oKcal);
    const pctErr = (absErr / oKcal) * 100;
    comparisons.push({
      id: row.recipe_id,
      name: row.name,
      servings: oracle.calculationBasis.servings,
      oKcal: +oKcal.toFixed(1),
      cKcal: +cKcal.toFixed(1),
      diff: +(cKcal - oKcal).toFixed(1),
      pctErr: +pctErr.toFixed(1),
      cov: calc.line_coverage,
      unres: calc.unresolved.map(u => u.raw),
      oProt: oracle.values?.protein_g,
      cProt: calc.per_serving?.protein_g,
      oCarbs: oracle.values?.carbs_g,
      cCarbs: calc.per_serving?.carbs_g,
      oFat: oracle.values?.fat_g,
      cFat: calc.per_serving?.fat_g,
    });
  }
  db.close();

  if (!comparisons.length) return null;
  const pcts = comparisons.map(c => c.pctErr).sort((a, b) => a - b);
  const absErrs = comparisons.map(c => Math.abs(c.diff)).sort((a, b) => a - b);
  const mae = absErrs.reduce((s, x) => s + x, 0) / absErrs.length;
  const mape = pcts.reduce((s, x) => s + x, 0) / pcts.length;
  const medPct = pcts[Math.floor(pcts.length / 2)];
  const medAbs = absErrs[Math.floor(absErrs.length / 2)];
  const w10 = comparisons.filter(c => c.pctErr <= 10).length;
  const w20 = comparisons.filter(c => c.pctErr <= 20).length;
  const w30 = comparisons.filter(c => c.pctErr <= 30).length;
  const signedBias = comparisons.reduce((s, c) => s + c.diff, 0) / comparisons.length;

  console.log(`\n=== ORACLE BENCHMARK (${comparisons.length} hand-reviewed ingredient_sum dishes) ===`);
  console.log({
    n: comparisons.length,
    MAE_kcal: +mae.toFixed(1),
    Median_Abs_kcal: +medAbs.toFixed(1),
    MAPE_pct: +mape.toFixed(1),
    Median_PctErr: +medPct.toFixed(1),
    Signed_Bias_kcal: +signedBias.toFixed(1),
    Within_10pct: `${w10}/${comparisons.length} (${(100 * w10 / comparisons.length).toFixed(1)}%)`,
    Within_20pct: `${w20}/${comparisons.length} (${(100 * w20 / comparisons.length).toFixed(1)}%)`,
    Within_30pct: `${w30}/${comparisons.length} (${(100 * w30 / comparisons.length).toFixed(1)}%)`,
  });

  const worst = [...comparisons].sort((a, b) => b.pctErr - a.pctErr).slice(0, 10);
  console.log('TOP 10 ORACLE DIFFS:');
  for (const w of worst) {
    console.log(`  ${w.id.padEnd(15)} ${w.name.slice(0, 32).padEnd(32)} | oracle=${String(w.oKcal).padStart(6)} calc=${String(w.cKcal).padStart(6)} (${w.diff >= 0 ? '+' : ''}${w.diff}, ${w.pctErr}%) cov=${w.cov} unres=${w.unres.length}`);
  }
  return {
    n: comparisons.length,
    mae_kcal: +mae.toFixed(1),
    median_abs_kcal: +medAbs.toFixed(1),
    mape_pct: +mape.toFixed(1),
    median_pct_err: +medPct.toFixed(1),
    signed_bias_kcal: +signedBias.toFixed(1),
    within_10pct: w10,
    within_20pct: w20,
    within_30pct: w30,
    worst,
  };
}

async function writeGzJsonl(path, rows) {
  const gz = createGzip({ level: 6 });
  const out = createWriteStream(path);
  gz.pipe(out);
  for (const row of rows) {
    if (!gz.write(JSON.stringify(row) + '\n')) {
      await new Promise(r => gz.once('drain', r));
    }
  }
  gz.end();
  await new Promise((res, rej) => { out.on('finish', res); out.on('error', rej); });
}

export async function loadDictionaryMap(dictPointerOrFile) {
  const dictMap = new Map();
  if (!dictPointerOrFile || !existsSync(dictPointerOrFile)) return dictMap;
  const raw = JSON.parse(await readFile(dictPointerOrFile, 'utf8'));
  const target = raw.dictionary_path ? JSON.parse(await readFile(raw.dictionary_path, 'utf8')) : raw;
  for (const [k, v] of Object.entries(target.entries || {})) {
    dictMap.set(k, v);
  }
  return dictMap;
}

async function main() {
  const { values } = parseArgs({
    options: {
      input: { type: 'string', default: DEFAULT_INPUT },
      config: { type: 'string', default: DEFAULT_CONFIG },
      dict: { type: 'string', default: DEFAULT_DICT },
      outDir: { type: 'string', default: DEFAULT_OUT_DIR },
      oracleDb: { type: 'string', default: DEFAULT_ORACLE_DB },
      benchmarkOnly: { type: 'boolean', default: false },
    },
  });

  const outDir = resolve(values.outDir);
  await mkdir(outDir, { recursive: true });

  const { config } = await readConfig(values.config);
  const ctx = await loadCompleteProfiles(config);
  const dictMap = await loadDictionaryMap(resolve(values.dict));
  console.log(`Loaded ${ctx.profiles.size} profiles and ${dictMap.size} DeepSeek dictionary entries.`);

  const oracleReport = runOracleBenchmark(resolve(values.oracleDb), ctx, dictMap);
  if (values.benchmarkOnly) return;

  const rl = createInterface({ input: createReadStream(resolve(values.input)).pipe(createGunzip()), crlfDelay: Infinity });

  const passedClean = [];
  const flaggedForRepair = [];
  const flagCounts = new Map();
  const nutNonNull = Object.fromEntries(NUTRIENTS.map(n => [n, 0]));
  const nutNonNullClean = Object.fromEntries(NUTRIENTS.map(n => [n, 0]));
  let total = 0;
  let totalActiveLines = 0;
  let totalResolvedLines = 0;

  for await (const line of rl) {
    if (!line.trim()) continue;
    const dish = JSON.parse(line);
    total++;
    const nutrition = calculateDishNutrition(dish, ctx, dictMap);
    totalActiveLines += nutrition.active_lines;
    totalResolvedLines += nutrition.resolved_lines;

    for (const n of NUTRIENTS) {
      if (nutrition.per_serving[n] !== null) {
        nutNonNull[n]++;
        if (nutrition.passed_clean) nutNonNullClean[n]++;
      }
    }
    for (const f of nutrition.flags) flagCounts.set(f, (flagCounts.get(f) || 0) + 1);

    const record = { ...dish, nutrition };
    if (nutrition.passed_clean) passedClean.push(record);
    else flaggedForRepair.push(record);
  }

  const allPath = join(outDir, 'all_calculated_30161.jsonl.gz');
  const cleanPath = join(outDir, 'passed_clean.jsonl.gz');
  const flaggedPath = join(outDir, 'flagged_for_repair.jsonl.gz');
  const summaryPath = join(outDir, 'calculation_summary.json');

  await writeGzJsonl(allPath, [...passedClean, ...flaggedForRepair]);
  await writeGzJsonl(cleanPath, passedClean);
  await writeGzJsonl(flaggedPath, flaggedForRepair);

  // Print diagnostic cross-check against ref_pub_kcal if present (diagnostic ONLY — never copied!)
  const pubDiffs = [];
  for (const r of passedClean) {
    const pk = r.ref_pub_kcal;
    const ck = r.nutrition?.per_serving?.kcal;
    if (Number.isFinite(pk) && pk >= 30 && pk <= 2500 && Number.isFinite(ck) && ck > 0) {
      pubDiffs.push(Math.abs(ck - pk) / pk * 100);
    }
  }
  let pubBenchmark = null;
  if (pubDiffs.length >= 20) {
    pubDiffs.sort((a, b) => a - b);
    const med = pubDiffs[Math.floor(pubDiffs.length / 2)];
    const w15 = pubDiffs.filter(x => x <= 15).length;
    const w25 = pubDiffs.filter(x => x <= 25).length;
    const w35 = pubDiffs.filter(x => x <= 35).length;
    pubBenchmark = {
      compared_clean_dishes: pubDiffs.length,
      median_pct_diff_vs_publisher: +med.toFixed(1),
      within_15pct: `${w15}/${pubDiffs.length} (${(100 * w15 / pubDiffs.length).toFixed(1)}%)`,
      within_25pct: `${w25}/${pubDiffs.length} (${(100 * w25 / pubDiffs.length).toFixed(1)}%)`,
      within_35pct: `${w35}/${pubDiffs.length} (${(100 * w35 / pubDiffs.length).toFixed(1)}%)`,
    };
  }

  const summary = {
    created_at: new Date().toISOString(),
    total_dishes: total,
    passed_clean: passedClean.length,
    passed_clean_pct: +(100 * passedClean.length / total).toFixed(2),
    flagged_for_repair: flaggedForRepair.length,
    flagged_pct: +(100 * flaggedForRepair.length / total).toFixed(2),
    total_active_lines: totalActiveLines,
    total_resolved_lines: totalResolvedLines,
    active_line_resolution_pct: +(100 * totalResolvedLines / Math.max(1, totalActiveLines)).toFixed(2),
    flag_breakdown: Object.fromEntries([...flagCounts.entries()].sort((a, b) => b[1] - a[1])),
    nutrient_coverage_all: Object.fromEntries(NUTRIENTS.map(n => [n, { count: nutNonNull[n], pct: +(100 * nutNonNull[n] / total).toFixed(2) }])),
    nutrient_coverage_clean: Object.fromEntries(NUTRIENTS.map(n => [n, { count: nutNonNullClean[n], pct: +(100 * nutNonNullClean[n] / Math.max(1, passedClean.length)).toFixed(2) }])),
    oracle_benchmark: oracleReport,
    publisher_diagnostic_crosscheck: pubBenchmark,
    outputs: { allPath, cleanPath, flaggedPath },
  };
  await writeFile(summaryPath, JSON.stringify(summary, null, 2));

  console.log(`\n=== FULL ${total}-DISH 11-NUTRIENT CALCULATION SUMMARY ===`);
  console.log(JSON.stringify({
    total_dishes: summary.total_dishes,
    passed_clean: `${summary.passed_clean} (${summary.passed_clean_pct}%)`,
    flagged_for_repair: `${summary.flagged_for_repair} (${summary.flagged_pct}%)`,
    active_line_resolution_pct: summary.active_line_resolution_pct,
    flag_breakdown: summary.flag_breakdown,
    nutrient_coverage_clean: Object.fromEntries(NUTRIENTS.map(n => [n, `${summary.nutrient_coverage_clean[n].pct}%`])),
    publisher_diagnostic_crosscheck: pubBenchmark,
  }, null, 2));

  // Print classic staple dish nutrition spot-checks
  const staples = new Set([
    'palak paneer', 'butter chicken', 'masala dosa', 'ragi dosa', 'samosa', 'dal tadka', 'rajma masala', 'jalebi', 'idli', 'poha',
    'spaghetti carbonara', 'pad thai', 'guacamole', 'miso soup', 'coq au vin', 'ratatouille', 'tiramisu', 'bibimbap', 'paella', 'moussaka', 'chicken parmesan', 'beef stroganoff', 'french onion soup', 'kung pao chicken', 'pho', 'ramen',
  ]);
  console.log('\n=== CLASSIC DISH SPOT-CHECKS (per serving) ===');
  let shown = 0;
  for (const r of [...passedClean, ...flaggedForRepair]) {
    if (staples.has((r.canonical_name || '').toLowerCase()) && shown < 25) {
      shown++;
      const ps = r.nutrition.per_serving;
      console.log(
        `  [${(r.cuisine || 'IN').slice(0, 8).padEnd(8)}] ${r.canonical_name.padEnd(22)} | serv=${r.servings} (${r.nutrition.serving_g ?? '?'}g) | ${String(ps.kcal).padStart(5)} kcal | P=${ps.protein_g}g C=${ps.carbs_g}g F=${ps.fat_g}g Fb=${ps.fiber_g}g Sug=${ps.sugar_g}g SatF=${ps.sat_fat_g}g Na=${ps.sodium_mg ?? 'null'} | ${r.nutrition.passed_clean ? 'CLEAN' : r.nutrition.flags.join(',')}`
      );
    }
  }
}

if (import.meta.main) {
  main().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
