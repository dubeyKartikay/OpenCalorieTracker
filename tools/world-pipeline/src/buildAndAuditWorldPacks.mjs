import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip } from 'node:zlib';
import { buildPack, validatePack } from '../../pack-builder/src/index.ts';

const DEFAULT_USDA = 'tools/india-pipeline/dist/sources/sr-legacy/FoodData_Central_sr_legacy_food_csv_2018-04';
const DEFAULT_IFCT = 'tools/india-pipeline/dist/sources/ifct.csv';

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
};

function cuisineInfo(cuisine) {
  if (CUISINE_META[cuisine]) return CUISINE_META[cuisine];
  const slug = String(cuisine || 'other').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'other';
  return { slug, label: cuisine || 'Other', region: null };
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

/**
 * Universal math & physics release-blocking audit gate.
 */
function auditVerifiedRow(row) {
  const defects = [];
  const ps = row.per_serving || {};
  const servingG = row.serving_g;

  if (!Number.isFinite(ps.kcal) || !Number.isFinite(ps.protein_g) || !Number.isFinite(ps.carbs_g) || !Number.isFinite(ps.fat_g)) {
    defects.push('missing_core_macros');
  }
  if (!Number.isFinite(servingG) || servingG <= 0) {
    defects.push('invalid_serving_g');
  } else {
    const macroSum = (ps.protein_g ?? 0) + (ps.carbs_g ?? 0) + (ps.fat_g ?? 0);
    if (macroSum > servingG + 0.05) defects.push(`massOverServing(${macroSum.toFixed(1)}>${servingG})`);
    if ((ps.kcal * 100) / servingG > 900) defects.push(`kcalPer100gOutlier(${((ps.kcal * 100) / servingG).toFixed(0)})`);
  }

  if (ps.sat_fat_g !== null && ps.sat_fat_g > ps.fat_g + 0.05) {
    defects.push(`satFatOverFat(${ps.sat_fat_g}>${ps.fat_g})`);
  }
  if (ps.fiber_g !== null && ps.sugar_g !== null && ps.fiber_g + ps.sugar_g > ps.carbs_g + 0.05) {
    defects.push(`fiberAndSugarAboveCarbs(${ps.fiber_g}+${ps.sugar_g}>${ps.carbs_g})`);
  }

  return defects;
}

function rowToPackFood(row, cuisineLabel, usedIds) {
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
      catalog: { type: 'string', default: 'tools/world-pipeline/dist/pilot_verified.jsonl.gz' },
      outDir: { type: 'string', default: 'tools/world-pipeline/dist/pilot-packs' },
      usda: { type: 'string', default: DEFAULT_USDA },
      ifct: { type: 'string', default: DEFAULT_IFCT },
      version: { type: 'string', default: '2026.3-world-v3' },
    },
  });

  const outDir = resolve(values.outDir);
  await mkdir(outDir, { recursive: true });

  const rows = await readJsonlAny(resolve(values.catalog));
  console.log(`Loaded ${rows.length} verified dishes. Running universal math & physics release gate...`);

  // 1. Run math & physics audit over every single row
  const defectCounts = {};
  const flaggedRows = [];
  const byCuisine = new Map();
  const archiveDiffs = [];

  for (const row of rows) {
    const defects = auditVerifiedRow(row);
    if (defects.length > 0) {
      flaggedRows.push({ rep_id: row.rep_id, name: row.canonical_name, cuisine: row.cuisine, defects });
      for (const d of defects) {
        const key = d.split('(')[0].split(':')[0];
        defectCounts[key] = (defectCounts[key] || 0) + 1;
      }
    }
    if (Number.isFinite(row.archive_kcal) && row.archive_kcal >= 25 && Number.isFinite(row.archive_servings) && Math.abs(row.archive_servings - row.servings) <= 0.5) {
      archiveDiffs.push(Math.abs(row.per_serving.kcal - row.archive_kcal) / row.archive_kcal);
    }
    const cui = row.cuisine || 'Other';
    if (!byCuisine.has(cui)) byCuisine.set(cui, []);
    byCuisine.get(cui).push(row);
  }

  archiveDiffs.sort((a, b) => a - b);
  const medianArchiveDiffPct = archiveDiffs.length
    ? Math.round(archiveDiffs[Math.floor(archiveDiffs.length / 2)] * 1000) / 10
    : null;
  const p90ArchiveDiffPct = archiveDiffs.length
    ? Math.round(archiveDiffs[Math.floor(archiveDiffs.length * 0.9)] * 1000) / 10
    : null;

  // 2. Build & validate one .octpack.sqlite per cuisine
  const sortedCuisines = [...byCuisine.entries()].sort((a, b) => b[1].length - a[1].length);
  const manifestEntries = [];
  let totalPackedFoods = 0;
  let totalBytes = 0;
  let invalidPacks = 0;

  for (const [cuisine, dishes] of sortedCuisines) {
    const info = cuisineInfo(cuisine);
    const usedIds = new Set();
    const foods = dishes.map(d => rowToPackFood(d, info.label, usedIds));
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
        attribution_text: 'Recipes sourced from RecipeDB (Batra et al., IIIT-Delhi, CC BY-NC-SA 3.0). All 11 nutrients calculated deterministically from quantified ingredients using USDA FoodData Central SR Legacy and IFCT 2017 reference profiles.',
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
    const avgServingG = Math.round((foods.reduce((s, f) => s + f.serving_g, 0) / foods.length) * 10) / 10;

    manifestEntries.push({
      cuisine,
      label: info.label,
      slug: info.slug,
      pack_id: packId,
      file: filename,
      region: info.region,
      foods_count: foods.length,
      size_bytes: sizeBytes,
      valid: report.valid,
      avg_kcal: avgKcal,
      avg_serving_g: avgServingG,
    });
  }

  // 3. Deterministic 20-dish stratified blind spot-check sample across cuisines
  const spotCheck = [];
  const stride = Math.max(1, Math.floor(rows.length / 20));
  for (let i = 0; i < rows.length && spotCheck.length < 20; i += stride) {
    const r = rows[i];
    spotCheck.push({
      rep_id: r.rep_id,
      name: r.canonical_name,
      cuisine: r.cuisine,
      category: r.category,
      servings: r.servings,
      serving_g: r.serving_g,
      kcal: r.per_serving.kcal,
      archive_kcal: r.archive_kcal,
      P: r.per_serving.protein_g,
      C: r.per_serving.carbs_g,
      F: r.per_serving.fat_g,
      Na: r.per_serving.sodium_mg,
      assumptions: r.assumptions,
      top_components: (r.components || []).slice(0, 4).map(c => `${c.raw} -> ${c.profile_name} (${c.grams}g)`),
    });
  }

  const auditReport = {
    version: values.version,
    total_dishes: rows.length,
    total_packs: manifestEntries.length,
    total_packed_foods: totalPackedFoods,
    total_bytes: totalBytes,
    invalid_packs: invalidPacks,
    flagged_rows_count: flaggedRows.length,
    defect_counts: defectCounts,
    archive_matched_count: archiveDiffs.length,
    median_archive_kcal_diff_pct: medianArchiveDiffPct,
    p90_archive_kcal_diff_pct: p90ArchiveDiffPct,
    passed_release_gate: flaggedRows.length === 0 && invalidPacks === 0,
    flagged_samples: flaggedRows.slice(0, 25),
    spot_check_20: spotCheck,
  };

  await writeFile(join(outDir, 'world_packs_manifest.json'), JSON.stringify({
    version: values.version,
    total_packs: manifestEntries.length,
    total_foods: totalPackedFoods,
    total_bytes: totalBytes,
    packs: manifestEntries,
  }, null, 2));
  await writeFile(join(outDir, 'world_packs_audit_v3.json'), JSON.stringify(auditReport, null, 2));

  console.log('\n=== STAGE 3 RELEASE GATE SUMMARY ===');
  console.log(JSON.stringify({
    total_dishes: auditReport.total_dishes,
    total_packs: auditReport.total_packs,
    invalid_packs: auditReport.invalid_packs,
    flagged_rows_count: auditReport.flagged_rows_count,
    defect_counts: auditReport.defect_counts,
    median_archive_kcal_diff_pct: auditReport.median_archive_kcal_diff_pct,
    p90_archive_kcal_diff_pct: auditReport.p90_archive_kcal_diff_pct,
    passed_release_gate: auditReport.passed_release_gate,
  }, null, 2));

  console.log('\n=== 20-DISH BLIND SPOT-CHECK ===');
  for (const s of spotCheck) {
    console.log(
      `- [${s.cuisine}] ${s.name} (${s.category}, ${s.servings} serv, ${s.serving_g}g): ${s.kcal} kcal (arch=${s.archive_kcal ?? 'n/a'}) | P=${s.P}g C=${s.C}g F=${s.F}g Na=${s.Na ?? 'null'}mg` +
      (s.assumptions?.length ? ` | notes: ${s.assumptions.join('; ')}` : ''),
    );
  }

  if (!auditReport.passed_release_gate) {
    console.error('\nRELEASE GATE FAILED: audit defects or invalid packs detected.');
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
