import { normalizeExactKey } from '../../pack-builder/src/vocab.ts';
import { GENERIC_PRODUCT_NAMES } from './normalize.mjs';

const MULTIPACK_RE = /\b\d+\s*[x×*]\s*\d+(?:[.,]\d+)?\s*(?:ml|cl|dl|l|g|kg|oz|fl\s*oz)\b/gi;
const PACK_COUNT_RE = /\b(?:pack\s+of\s+\d+|x\d{2,3}|\d+\s*(?:pack|pk|cans?|bottles?|bars?|pouches?|sachets?|pcs?|pieces?|count|ct))\b/gi;
const SIZE_TOKEN_RE = /\b\d+(?:[.,]\d+)?\s*(?:ml|cl|dl|l|lt|litres?|liters?|g|gr|gm|grams?|kg|fl\s*oz|oz|z)\b/gi;
const EMPTY_PARENS_RE = /\(\s*[-–/,]*\s*\)|\[\s*[-–/,]*\s*\]/g;

/** Strip pack/can/bottle size tokens from a display name while keeping flavor/diet variants intact. */
export function stripPackSizeSuffix(name) {
  if (typeof name !== 'string') return '';
  const stripped = name
    .replace(MULTIPACK_RE, ' ')
    .replace(PACK_COUNT_RE, ' ')
    .replace(SIZE_TOKEN_RE, ' ')
    .replace(EMPTY_PARENS_RE, ' ')
    .replace(/[\s,\-–—|/]+$/g, '')
    .replace(/^[\s,\-–—|/]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.length >= 2 ? stripped : name.trim();
}

/** Tolerance-based nutrition compatibility check (avoids hard rounding-boundary splits). */
function macrosCompatible(a, b, basis) {
  if (basis === 'per_serving') {
    const maxK = Math.max(a.kcal, b.kcal);
    return Math.abs(a.kcal - b.kcal) <= Math.max(20, maxK * 0.14)
      && Math.abs(a.protein_g - b.protein_g) <= 5
      && Math.abs(a.carbs_g - b.carbs_g) <= 7
      && Math.abs(a.fat_g - b.fat_g) <= 5;
  }
  const maxK = Math.max(a.kcal, b.kcal);
  if ((a.kcal <= 5 && b.kcal >= 15) || (b.kcal <= 5 && a.kcal >= 15)) return false;
  return Math.abs(a.kcal - b.kcal) <= Math.max(10, maxK * 0.12)
    && Math.abs(a.protein_g - b.protein_g) <= 5
    && Math.abs(a.carbs_g - b.carbs_g) <= 8
    && Math.abs(a.fat_g - b.fat_g) <= 5;
}

function canonicalNameKey(name, brand) {
  const brandNorm = brand ? normalizeExactKey(brand) : '';
  const strippedName = stripPackSizeSuffix(name);
  let nameNorm = normalizeExactKey(strippedName);
  // Canonicalize well-known spelling/synonym variants for dedupe ONLY (original names kept as aliases!)
  nameNorm = nameNorm
    .replace(/\bkit kat\b/g, 'kitkat')
    .replace(/\bcoke\b/g, 'coca cola')
    .replace(/\bredbull\b/g, 'red bull')
    .replace(/\bheinz tomato ketchup\b/g, 'heinz ketchup')
    .replace(/\bamul pasteurized butter\b/g, 'amul butter')
    .replace(/\bcoca cola zero sugar\b/g, 'coca cola zero')
    .replace(/\bcoca cola zero calorie\b/g, 'coca cola zero');
  // Strip redundant default-variant suffixes ("original", "original taste", "classic") when brand is present
  const withoutDefaultSuffix = nameNorm
    .replace(/\s+(?:original\s+taste|original|classic|energy\s+drink|regular)$/g, '')
    .trim();
  if (brandNorm && withoutDefaultSuffix && (withoutDefaultSuffix === brandNorm || withoutDefaultSuffix.startsWith(`${brandNorm} `))) {
    nameNorm = withoutDefaultSuffix;
  }
  if (brandNorm && nameNorm && !` ${nameNorm} `.includes(` ${brandNorm} `)) {
    nameNorm = `${brandNorm} ${nameNorm}`;
  }
  return { brandNorm, nameNorm, strippedNorm: normalizeExactKey(strippedName) };
}

export function buildDedupeKey(candidate) {
  const { brandNorm, nameNorm } = canonicalNameKey(candidate.name, candidate.brand);
  return `${brandNorm}|${nameNorm}`;
}

function representativeScore(c) {
  const isCleanAscii = /^[A-Za-z0-9\s&'.,\-+/()!%]+$/.test(c.name) ? 1 : 0;
  const hasSizeInName = stripPackSizeSuffix(c.name) !== c.name ? 0 : 1;
  const hasServing = (c.serving_g !== null || c.serving_ml !== null) ? 1 : 0;
  return (
    isCleanAscii * 1_000_000 +
    hasSizeInName * 50_000 +
    c.uniqueScans * 100 +
    c.optionalPresent * 25 +
    hasServing * 20 +
    Math.round((c.completeness ?? 0) * 10)
  );
}

function mergeGroup(group, { maxBarcodesPerFood, maxUnitsPerFood, maxAliasesPerFood }) {
  group.sort((a, b) => representativeScore(b) - representativeScore(a) || a.id.localeCompare(b.id));
  const rep = group[0];

  const cleanName = group.length > 1 || rep.units.length > 0
    ? stripPackSizeSuffix(rep.name)
    : rep.name;

  let combinedScans = 0;
  let combinedSkuCount = 0;
  const countrySet = new Set();
  const barcodeMap = new Map();
  const units = [];
  const aliasMap = new Map();
  const mainNameNorm = normalizeExactKey(cleanName);

  const mergedNutrients = { ...rep.nutrients };
  let serving_g = rep.serving_g;
  let serving_ml = rep.serving_ml;

  const isNearExistingUnit = (u) => units.some((ex) => {
    if (u.grams !== null && ex.grams !== null) {
      return Math.abs(ex.grams - u.grams) <= Math.max(2, u.grams * 0.03);
    }
    if (u.ml !== null && ex.ml !== null) {
      return Math.abs(ex.ml - u.ml) <= Math.max(2, u.ml * 0.03);
    }
    return false;
  });

  for (const item of group) {
    combinedScans += item.uniqueScans;
    combinedSkuCount += item.skuCount ?? 1;
    for (const c of item.countries) countrySet.add(c);

    const itemBarcodes = item.barcodes ?? (item.barcode ? [item.barcode] : []);
    for (const bc of itemBarcodes) {
      const key = bc.gtin14 ?? bc.raw_code;
      const existing = barcodeMap.get(key);
      if (!existing || item.uniqueScans > existing.scans) {
        barcodeMap.set(key, {
          raw_code: bc.raw_code,
          symbology: bc.symbology,
          gtin14: bc.gtin14 ?? bc.raw_code,
          scans: item.uniqueScans,
        });
      }
    }

    for (const u of item.units) {
      if (rep.basis === 'per_100g' && u.grams === null) continue;
      if (rep.basis === 'per_100ml' && u.ml === null) continue;
      if (units.length < maxUnitsPerFood && !isNearExistingUnit(u)) {
        units.push(u);
      }
    }

    if (serving_g === null && rep.basis === 'per_100g' && item.serving_g !== null) {
      serving_g = item.serving_g;
    }
    if (serving_ml === null && rep.basis === 'per_100ml' && item.serving_ml !== null) {
      serving_ml = item.serving_ml;
    }

    for (const key of ['fiber_g', 'sugar_g', 'sat_fat_g', 'sodium_mg', 'calcium_mg', 'iron_mg', 'potassium_mg']) {
      if (mergedNutrients[key] === null && item.nutrients[key] !== null) {
        mergedNutrients[key] = item.nutrients[key];
      }
    }

    const extraAliases = [
      ...item.aliases,
      ...(item.name !== cleanName ? [{ alias: stripPackSizeSuffix(item.name), lang: null }] : []),
    ];
    for (const a of extraAliases) {
      const norm = normalizeExactKey(a.alias);
      if (!norm || norm === mainNameNorm || aliasMap.has(norm)) continue;
      if (aliasMap.size < maxAliasesPerFood) {
        aliasMap.set(norm, { alias: a.alias, lang: a.lang ?? null });
      }
    }
  }

  const barcodes = [...barcodeMap.values()]
    .sort((a, b) => b.scans - a.scans || a.raw_code.localeCompare(b.raw_code))
    .slice(0, maxBarcodesPerFood)
    .map(({ raw_code, symbology, gtin14 }) => ({ raw_code, symbology, gtin14 }));

  units.sort((a, b) => (a.ml ?? a.grams ?? 0) - (b.ml ?? b.grams ?? 0));
  const optionalPresent = [
    mergedNutrients.fiber_g,
    mergedNutrients.sugar_g,
    mergedNutrients.sat_fat_g,
    mergedNutrients.sodium_mg,
    mergedNutrients.calcium_mg,
    mergedNutrients.iron_mg,
    mergedNutrients.potassium_mg,
  ].filter((v) => v !== null).length;

  return {
    ...rep,
    name: cleanName,
    serving_g,
    serving_ml,
    nutrients: mergedNutrients,
    optionalPresent,
    uniqueScans: combinedScans,
    skuCount: combinedSkuCount,
    countries: [...countrySet],
    barcodes,
    units,
    aliases: [...aliasMap.values()],
  };
}

/** Cluster items sharing the same (brand, name) key by macro compatibility (allowing 100g/100ml cross-merges for condiments like ketchup!). */
function clusterByMacros(items) {
  items.sort((a, b) => representativeScore(b) - representativeScore(a) || a.id.localeCompare(b.id));
  const clusters = [];
  for (const item of items) {
    let placed = false;
    for (const cluster of clusters) {
      const anchor = cluster[0];
      // Allow per_100g and per_100ml to merge when exact same brand + product name (e.g. Heinz Tomato Ketchup),
      // while keeping per_serving strictly separate.
      const basisCompatible = anchor.basis === item.basis
        || (anchor.basis !== 'per_serving' && item.basis !== 'per_serving');
      if (basisCompatible && macrosCompatible(anchor.nutrients, item.nutrients, anchor.basis)) {
        cluster.push(item);
        placed = true;
        break;
      }
    }
    if (!placed) clusters.push([item]);
  }
  return clusters;
}

/**
 * Two-pass SKU deduplication:
 * - Pass 1: Collapse multi-size / multipack / multi-country SKUs sharing (brand, stripped name)
 *   with tolerance-based macro matching (and cross-merging per_100g/per_100ml splits like Heinz Ketchup).
 *   Caps identical (brand, name) variants to at most 2 distinct formulations (e.g., regular vs reduced-sugar).
 * - Pass 2: Collapse parent-brand vs consumer-brand duplicates with identical distinctive product names
 *   (e.g., "Nutella [Ferrero]" + "Nutella [Nutella]").
 */
export function deduplicateCandidates(candidates, options = {}) {
  const limits = {
    maxBarcodesPerFood: options.maxBarcodesPerFood ?? 24,
    maxUnitsPerFood: options.maxUnitsPerFood ?? 6,
    maxAliasesPerFood: options.maxAliasesPerFood ?? 6,
  };
  const maxVariantsPerExactBrandName = options.maxVariantsPerExactBrandName ?? 2;

  // Pass 1: group by (brandNorm, nameNorm), macro-cluster, and cap identical (brand, name) spam
  const pass1Buckets = new Map();
  for (const candidate of candidates) {
    const key = buildDedupeKey(candidate);
    let list = pass1Buckets.get(key);
    if (!list) {
      list = [];
      pass1Buckets.set(key, list);
    }
    list.push(candidate);
  }

  const pass1Items = [];
  for (const list of pass1Buckets.values()) {
    const clusters = clusterByMacros(list);
    const mergedClusters = clusters
      .map((cluster) => mergeGroup(cluster, limits))
      .sort((a, b) => b.uniqueScans - a.uniqueScans || representativeScore(b) - representativeScore(a));
    // Keep top 2 distinct formulations for the exact same (brand, name) (e.g., standard + low-sugar),
    // preventing 12 duplicate Heinz Tomato Ketchup or 3 Kraft Smooth Peanut Butter rows.
    for (const item of mergedClusters.slice(0, maxVariantsPerExactBrandName)) {
      pass1Items.push(item);
    }
  }

  // Pass 2: merge parent-brand vs consumer-brand duplicates when stripped nameNorm is distinctive & identical
  const pass2Buckets = new Map();
  const passthrough = [];
  for (const item of pass1Items) {
    const nameNorm = normalizeExactKey(item.name);
    if (!nameNorm || GENERIC_PRODUCT_NAMES.has(nameNorm)) {
      passthrough.push(item);
      continue;
    }
    const key = nameNorm;
    let list = pass2Buckets.get(key);
    if (!list) {
      list = [];
      pass2Buckets.set(key, list);
    }
    list.push(item);
  }

  const finalItems = [...passthrough];
  for (const list of pass2Buckets.values()) {
    if (list.length === 1) {
      finalItems.push(list[0]);
      continue;
    }
    list.sort((a, b) => representativeScore(b) - representativeScore(a) || a.id.localeCompare(b.id));
    const clusters = [];
    for (const item of list) {
      const itemNameNorm = normalizeExactKey(item.name);
      const itemBrandNorm = normalizeExactKey(item.brand ?? '');
      let placed = false;
      for (const cluster of clusters) {
        const anchor = cluster[0];
        const basisCompatible = anchor.basis === item.basis
          || (anchor.basis !== 'per_serving' && item.basis !== 'per_serving');
        if (!basisCompatible || !macrosCompatible(anchor.nutrients, item.nutrients, anchor.basis)) continue;
        const anchorBrandNorm = normalizeExactKey(anchor.brand ?? '');
        const brandCompatible =
          !itemBrandNorm
          || !anchorBrandNorm
          || itemBrandNorm === anchorBrandNorm
          || itemBrandNorm === itemNameNorm
          || anchorBrandNorm === itemNameNorm
          || itemBrandNorm.includes(anchorBrandNorm)
          || anchorBrandNorm.includes(itemBrandNorm);
        if (brandCompatible) {
          cluster.push(item);
          placed = true;
          break;
        }
      }
      if (!placed) clusters.push([item]);
    }
    for (const cluster of clusters) {
      finalItems.push(cluster.length === 1 ? cluster[0] : mergeGroup(cluster, limits));
    }
  }

  const cleanedFinal = finalItems.map((item) => ({
    ...item,
    barcodes: item.barcodes.map(({ raw_code, symbology }) => ({ raw_code, symbology })),
  }));

  return {
    items: cleanedFinal,
    stats: {
      inputCount: candidates.length,
      uniqueCount: cleanedFinal.length,
      mergedSkuCount: candidates.length - cleanedFinal.length,
    },
  };
}
