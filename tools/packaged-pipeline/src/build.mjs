import officialPacks from '../../../src/catalog/officialPacks.json' with { type: 'json' };
import { statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { buildPack } from '../../pack-builder/src/builder.ts';
import { validatePack } from '../../pack-builder/src/validator.ts';
import { deduplicateCandidates } from './dedupe.mjs';
import { streamJsonl } from './extract.mjs';
import {
  composeDisplayName,
  extractBrand,
  extractProductNameAndAliases,
  mapCategory,
  normalizeCountries,
} from './normalize.mjs';
import { extractAndValidateNutrition } from './nutrition.mjs';
import { selectAndScoreProducts } from './rank.mjs';
import { extractServingAndUnits, parseValidBarcode } from './units.mjs';

export const PACKAGED_PACK_ID = 'everyday-packaged';
export const DEFAULT_PACKAGED_VERSION = '2026.12-v2';

const SMOKE_QUERIES = [
  'red bull',
  'monster energy',
  'coca cola',
  'oreo',
  'nutella',
  'pringles',
  'lays',
  'maggi',
  'amul',
  'snickers',
];

function positiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Transform one raw Open Food Facts record (Parquet or JSONL shape) into a normalized
 * candidate ready for deduplication, or `{ ok: false, reason }` if rejected.
 */
export function normalizeOffRow(row) {
  if (!row || typeof row !== 'object') return { ok: false, reason: 'invalid_row' };

  const code = typeof row.code === 'string' ? row.code.trim() : '';
  const barcode = parseValidBarcode(code);
  if (!barcode) return { ok: false, reason: 'invalid_barcode' };

  const { name: rawName, aliases } = extractProductNameAndAliases(row);
  if (!rawName) return { ok: false, reason: 'missing_or_junk_name' };

  const brand = extractBrand(row.brands, row.brands_tags);
  // This pack is specifically for branded packaged foods (generic unbranded whole foods live in USDA/IFCT).
  if (!brand) return { ok: false, reason: 'missing_brand' };

  const name = composeDisplayName(rawName, brand);
  if (!name) return { ok: false, reason: 'missing_or_junk_name' };

  const nutrition = extractAndValidateNutrition(row, name);
  if (!nutrition.ok) return nutrition;

  const category = mapCategory(row.categories_tags);
  const { serving_g, serving_ml, units } = extractServingAndUnits(row, nutrition.basis, name, category, nutrition.nutrients.kcal);
  const countries = normalizeCountries(row.countries_tags);
  const uniqueScans = positiveInt(row.unique_scans_n ?? row.scans_n ?? 0);
  const completeness = typeof row.completeness === 'number' && Number.isFinite(row.completeness)
    ? Math.max(0, Math.min(1, row.completeness))
    : 0;

  return {
    ok: true,
    candidate: {
      id: `off:${barcode.gtin14}`,
      name,
      brand,
      category,
      prep_state: 'prepared',
      basis: nutrition.basis,
      serving_g,
      serving_ml,
      nutrients: nutrition.nutrients,
      optionalPresent: nutrition.optionalPresent,
      uniqueScans,
      completeness,
      countries,
      barcode,
      units,
      aliases,
    },
  };
}

/**
 * Build, validate, and report the Everyday Packaged Foods `.octpack.sqlite` pack
 * from an iterable/async-iterable of raw OFF records or a JSONL/JSONL.gz file.
 */
export async function buildPackagedPack({
  inputPath = null,
  rows = null,
  outPath,
  reportPath = null,
  limit = 100_000,
  version = DEFAULT_PACKAGED_VERSION,
  builtAt = new Date().toISOString(),
  log = console.error,
}) {
  if (!inputPath && !rows) {
    throw new Error('Either inputPath or rows must be supplied');
  }

  const startMs = Date.now();
  const sourceIterable = rows ?? streamJsonl(inputPath);
  const rejectionCounts = {};
  const candidates = [];
  let rawCount = 0;

  for await (const row of sourceIterable) {
    rawCount++;
    const result = normalizeOffRow(row);
    if (!result.ok) {
      rejectionCounts[result.reason] = (rejectionCounts[result.reason] ?? 0) + 1;
      continue;
    }
    candidates.push(result.candidate);
    if (rawCount % 100_000 === 0) {
      log(`  processed ${rawCount.toLocaleString('en-US')} raw rows (${candidates.length.toLocaleString('en-US')} clean)...`);
    }
  }

  log(`Normalized ${rawCount.toLocaleString('en-US')} rows -> ${candidates.length.toLocaleString('en-US')} clean candidates`);

  const deduped = deduplicateCandidates(candidates);
  log(
    `Deduplicated ${deduped.stats.inputCount.toLocaleString('en-US')} -> ${deduped.stats.uniqueCount.toLocaleString('en-US')} unique products (${deduped.stats.mergedSkuCount.toLocaleString('en-US')} duplicate SKUs merged)`,
  );

  const ranked = selectAndScoreProducts(deduped.items, { limit });
  log(`Selected ${ranked.stats.selectedCount.toLocaleString('en-US')} products across strata: ${JSON.stringify(ranked.stats.stratumCounts)}`);

  // Guard against duplicate food IDs and duplicate barcodes across different foods
  const seenIds = new Set();
  const seenBarcodes = new Set();
  const packFoods = [];
  let totalBarcodes = 0;
  let totalUnits = 0;

  for (const item of ranked.items) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    const uniqueBarcodes = [];
    for (const bc of item.barcodes) {
      const parsed = parseValidBarcode(bc.raw_code);
      const key = parsed?.gtin14 ?? bc.raw_code;
      if (seenBarcodes.has(key)) continue;
      seenBarcodes.add(key);
      uniqueBarcodes.push(bc);
    }
    totalBarcodes += uniqueBarcodes.length;
    totalUnits += item.units.length;
    packFoods.push({
      id: item.id,
      name: item.name,
      brand: item.brand,
      category: item.category,
      prep_state: item.prep_state,
      basis: item.basis,
      serving_g: item.serving_g,
      serving_ml: item.serving_ml,
      kcal: item.nutrients.kcal,
      protein_g: item.nutrients.protein_g,
      carbs_g: item.nutrients.carbs_g,
      fat_g: item.nutrients.fat_g,
      fiber_g: item.nutrients.fiber_g,
      sugar_g: item.nutrients.sugar_g,
      sat_fat_g: item.nutrients.sat_fat_g,
      sodium_mg: item.nutrients.sodium_mg,
      calcium_mg: item.nutrients.calcium_mg,
      iron_mg: item.nutrients.iron_mg,
      potassium_mg: item.nutrients.potassium_mg,
      quality_score: item.quality_score,
      aliases: item.aliases,
      units: item.units,
      barcodes: uniqueBarcodes,
    });
  }

  await mkdir(dirname(outPath), { recursive: true });
  const packName = officialPacks[PACKAGED_PACK_ID]?.name ?? 'Everyday packaged foods';
  const attributionText =
    `${packFoods.length.toLocaleString('en-US')} everyday packaged foods (${totalBarcodes.toLocaleString('en-US')} barcodes) curated from Open Food Facts (ODbL-1.0, text and nutrition data only; images excluded).`;

  const buildResult = await buildPack(
    {
      meta: {
        pack_id: PACKAGED_PACK_ID,
        name: packName,
        version,
        kind: 'branded',
        region: null,
        license: 'ODbL-1.0',
        attribution_text: attributionText,
        attribution_url: 'https://world.openfoodfacts.org/',
      },
      foods: packFoods,
      warnings: [],
    },
    outPath,
    {
      overwrite: true,
      builtAt,
      cleanSpamAliases: true,
      dedupeExactClones: true,
    },
  );

  const validation = validatePack(outPath);
  if (!validation.valid) {
    throw new Error(`Built pack failed validation: ${validation.errors.join('; ')}`);
  }

  // Country & category summaries + smoke checks
  const countryBreakdown = {};
  const categoryBreakdown = {};
  for (const item of ranked.items) {
    categoryBreakdown[item.category] = (categoryBreakdown[item.category] ?? 0) + 1;
    for (const c of item.countries) {
      countryBreakdown[c] = (countryBreakdown[c] ?? 0) + 1;
    }
  }
  const topCountries = Object.entries(countryBreakdown)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20);
  const topCategories = Object.entries(categoryBreakdown)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20);

  const smokeHits = {};
  for (const q of SMOKE_QUERIES) {
    const tokens = q.split(/\s+/);
    const hits = ranked.items
      .filter((item) => {
        const hay = `${item.name} ${item.brand ?? ''}`.toLowerCase().replace(/[^a-z0-9]+/g, ' ');
        return tokens.every((t) => hay.includes(t));
      })
      .slice(0, 3)
      .map((item) => ({
        name: item.name,
        brand: item.brand,
        kcal: item.nutrients.kcal,
        basis: item.basis,
        scans: item.uniqueScans,
        barcodes: item.barcodes.length,
        quality_score: item.quality_score,
      }));
    smokeHits[q] = hits;
  }

  const sizeBytes = statSync(outPath).size;
  const elapsedSec = Number(((Date.now() - startMs) / 1000).toFixed(2));

  const report = {
    pack_id: PACKAGED_PACK_ID,
    name: packName,
    version,
    built_at: builtAt,
    output: outPath,
    size_bytes: sizeBytes,
    size_mb: Number((sizeBytes / (1024 * 1024)).toFixed(2)),
    elapsed_sec: elapsedSec,
    counts: {
      raw_rows: rawCount,
      clean_candidates: candidates.length,
      deduplicated_unique: deduped.stats.uniqueCount,
      merged_duplicate_skus: deduped.stats.mergedSkuCount,
      final_foods: buildResult.report.counts.foods ?? 0,
      final_barcodes: buildResult.report.counts.food_barcodes ?? 0,
      final_units: buildResult.report.counts.food_units ?? 0,
      final_aliases: buildResult.report.counts.food_aliases ?? 0,
    },
    stratum_counts: ranked.stats.stratumCounts,
    rejection_counts: rejectionCounts,
    top_countries: Object.fromEntries(topCountries),
    top_categories: Object.fromEntries(topCategories),
    top_25_products: ranked.items.slice(0, 25).map((item) => ({
      name: item.name,
      brand: item.brand,
      category: item.category,
      basis: item.basis,
      kcal: item.nutrients.kcal,
      scans: item.uniqueScans,
      countries: item.countries.length,
      barcodes: item.barcodes.length,
      units: item.units.map((u) => u.label),
      stratum: item.stratum,
      quality_score: item.quality_score,
    })),
    smoke_checks: smokeHits,
    validation: {
      valid: validation.valid,
      warnings: buildResult.warnings,
      coverage: validation.coverage,
    },
  };

  if (reportPath) {
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  log(
    `Built ${outPath}: ${report.counts.final_foods.toLocaleString('en-US')} foods, ${report.counts.final_barcodes.toLocaleString('en-US')} barcodes, ${report.size_mb} MB (${elapsedSec}s)`,
  );

  return report;
}
