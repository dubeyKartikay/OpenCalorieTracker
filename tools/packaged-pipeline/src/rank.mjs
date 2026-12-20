const INDIA_COUNTRIES = new Set(['india']);
const NA_OCEANIA_COUNTRIES = new Set(['united-states', 'canada', 'australia', 'new-zealand']);
const EUROPE_COUNTRIES = new Set([
  'united-kingdom', 'ireland', 'germany', 'france', 'spain', 'italy', 'netherlands',
  'belgium', 'switzerland', 'austria', 'poland', 'sweden', 'norway', 'denmark',
  'finland', 'portugal', 'greece', 'czech-republic', 'czechia', 'hungary', 'romania',
  'bulgaria', 'croatia', 'slovakia', 'slovenia', 'luxembourg',
]);
const FRANCOPHONE_ONLY = new Set([
  'france', 'belgium', 'switzerland', 'luxembourg', 'reunion', 'guadeloupe',
  'martinique', 'french-polynesia', 'new-caledonia', 'french-guiana', 'mayotte', 'monaco',
]);

const MACRO_REGION_MAP = new Map([
  // South Asia
  ['india', 'south_asia'], ['pakistan', 'south_asia'], ['bangladesh', 'south_asia'],
  ['nepal', 'south_asia'], ['sri-lanka', 'south_asia'],
  // North America & Oceania
  ['united-states', 'na_oceania'], ['canada', 'na_oceania'], ['australia', 'na_oceania'], ['new-zealand', 'na_oceania'],
  // Europe (including French overseas territories so France + Reunion doesn't count as 2 continents)
  ...[...EUROPE_COUNTRIES].map((c) => [c, 'europe']),
  ['reunion', 'europe'], ['guadeloupe', 'europe'], ['martinique', 'europe'],
  ['french-polynesia', 'europe'], ['new-caledonia', 'europe'], ['french-guiana', 'europe'], ['mayotte', 'europe'],
  // East & Southeast Asia
  ['japan', 'east_se_asia'], ['south-korea', 'east_se_asia'], ['china', 'east_se_asia'],
  ['thailand', 'east_se_asia'], ['vietnam', 'east_se_asia'], ['singapore', 'east_se_asia'],
  ['malaysia', 'east_se_asia'], ['indonesia', 'east_se_asia'], ['philippines', 'east_se_asia'],
  ['taiwan', 'east_se_asia'], ['hong-kong', 'east_se_asia'],
  // Latin America
  ['mexico', 'latam'], ['brazil', 'latam'], ['argentina', 'latam'], ['colombia', 'latam'],
  ['chile', 'latam'], ['peru', 'latam'], ['ecuador', 'latam'], ['uruguay', 'latam'],
  // Middle East & North Africa
  ['united-arab-emirates', 'mena'], ['saudi-arabia', 'mena'], ['turkey', 'mena'], ['egypt', 'mena'],
  ['morocco', 'mena'], ['tunisia', 'mena'], ['algeria', 'mena'], ['israel', 'mena'], ['lebanon', 'mena'], ['qatar', 'mena'],
  // Sub-Saharan Africa
  ['south-africa', 'ssa'], ['nigeria', 'ssa'], ['kenya', 'ssa'], ['ghana', 'ssa'],
]);

// Major global everyday brands that qualify for global-staple priority when genuinely multi-country
// or well-scanned.
const GLOBAL_BRAND_SLUGS = new Set([
  'red bull', 'monster', 'monster energy', 'coca cola', 'coca-cola', 'pepsi', 'pepsico',
  'sprite', 'fanta', 'mountain dew', '7up', 'gatorade', 'powerade', 'prime', 'celsius',
  'nutella', 'ferrero', 'oreo', 'pringles', 'lay s', 'lays', 'doritos', 'cheetos',
  'snickers', 'kitkat', 'kit kat', 'mars', 'twix', 'bounty', 'm m s', 'mms', 'cadbury',
  'lindt', 'toblerone', 'haribo', 'skittles', 'kind', 'quest', 'clif', 'rxbar',
  'kellogg s', 'kelloggs', 'quaker', 'nestle', 'nescafe', 'maggi', 'heinz', 'hellmann s',
  'kraft', 'philadelphia', 'danone', 'activia', 'chobani', 'fage', 'alpro', 'oatly',
  'starbucks', 'nespresso', 'lipton', 'schweppes', 'perrier', 'san pellegrino', 'evian',
  'optimum nutrition', 'myprotein', 'muscleblaze', 'amul', 'britannia', 'haldiram s', 'parle',
]);

function normalizeBrandSlug(brand) {
  return (brand ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function hasAnyCountry(countries, set) {
  for (const c of countries) {
    if (set.has(c)) return true;
  }
  return false;
}

function distinctMacroRegions(countries) {
  const regions = new Set();
  for (const c of countries) {
    const r = MACRO_REGION_MAP.get(c);
    if (r) regions.add(r);
  }
  return regions.size;
}

function isFrancophoneOnly(countries) {
  return countries.length > 0 && countries.every((c) => FRANCOPHONE_ONLY.has(c));
}

function primaryEuropeCountry(countries) {
  if (isFrancophoneOnly(countries) && countries.includes('france')) return 'france';
  for (const c of countries) {
    if (EUROPE_COUNTRIES.has(c)) return c;
  }
  return null;
}

/** Compute intrinsic ranking score within a stratum (higher = more popular + better quality). */
function stratumRankValue(item) {
  const scanScore = Math.log1p(item.uniqueScans);
  const regionBoost = distinctMacroRegions(item.countries) * 0.9;
  const countryBoost = Math.min(2.2, Math.log1p(item.countries.length) * 0.65);
  const skuBoost = Math.min(1.5, Math.log1p(item.skuCount ?? 1) * 0.5);
  const qualityBonus = (item.optionalPresent / 7) * 0.8 + (item.units.length > 0 ? 0.3 : 0);
  const brandBonus = GLOBAL_BRAND_SLUGS.has(normalizeBrandSlug(item.brand)) ? 1.2 : 0;
  return scanScore * 2.1 + regionBoost + countryBoost + skuBoost + qualityBonus + brandBonus;
}

/**
 * Select up to `limit` products across balanced global + regional strata so one
 * country (e.g. France in raw OFF scans) never crowds out India, US, UK, or global brands.
 * Assigns a calibrated `quality_score` in [0.10, 1.00] used by pack-builder's `search_priority`.
 */
export function selectAndScoreProducts(items, options = {}) {
  const limit = options.limit ?? 100_000;
  const shares = options.shares ?? {
    global: 0.28,
    india: 0.22,
    naOceania: 0.24,
    europe: 0.16,
    rest: 0.10,
  };
  const europeSingleCountryCapFraction = options.europeSingleCountryCapFraction ?? 0.25;
  const overflowSingleCountryCapFraction = options.overflowSingleCountryCapFraction ?? 0.22;

  const quotas = {
    global: Math.round(limit * shares.global),
    india: Math.round(limit * shares.india),
    naOceania: Math.round(limit * shares.naOceania),
    europe: Math.round(limit * shares.europe),
    rest: Math.max(0, limit - Math.round(limit * shares.global) - Math.round(limit * shares.india) - Math.round(limit * shares.naOceania) - Math.round(limit * shares.europe)),
  };

  const byScoreDesc = (a, b) => stratumRankValue(b) - stratumRankValue(a) || b.uniqueScans - a.uniqueScans || a.id.localeCompare(b.id);

  // Global staples MUST span >= 2 macro-regions (e.g. Europe + US, or Europe + India) or >= 5 non-Francophone-only
  // countries, OR be a major global brand with solid cross-market or high-scan traction.
  // Prevents French supermarket items tagged [france, belgium, switzerland] from flooding Global!
  const globalPool = items
    .filter((item) => {
      const regions = distinctMacroRegions(item.countries);
      const isGlobalBrand = GLOBAL_BRAND_SLUGS.has(normalizeBrandSlug(item.brand));
      if (regions >= 2 && item.uniqueScans >= 3) return true;
      if (!isFrancophoneOnly(item.countries) && item.countries.length >= 5 && item.uniqueScans >= 5) return true;
      if (isGlobalBrand && !isFrancophoneOnly(item.countries) && item.uniqueScans >= 3) return true;
      return false;
    })
    .sort(byScoreDesc);

  const indiaPool = items
    .filter((item) => hasAnyCountry(item.countries, INDIA_COUNTRIES))
    .sort(byScoreDesc);

  const naPool = items
    .filter((item) => hasAnyCountry(item.countries, NA_OCEANIA_COUNTRIES))
    .sort(byScoreDesc);

  const europePool = items
    .filter((item) => hasAnyCountry(item.countries, EUROPE_COUNTRIES))
    .sort(byScoreDesc);

  const restPool = items
    .filter((item) =>
      !hasAnyCountry(item.countries, INDIA_COUNTRIES)
      && !hasAnyCountry(item.countries, NA_OCEANIA_COUNTRIES)
      && !hasAnyCountry(item.countries, EUROPE_COUNTRIES)
      && !isFrancophoneOnly(item.countries),
    )
    .sort(byScoreDesc);

  const selected = [];
  const selectedIds = new Set();
  const stratumCounts = { global: 0, india: 0, naOceania: 0, europe: 0, rest: 0, overflow: 0 };

  const takeFromPool = (pool, quota, stratumName, filterFn = null) => {
    let taken = 0;
    for (const item of pool) {
      if (taken >= quota || selected.length >= limit) break;
      if (selectedIds.has(item.id)) continue;
      if (filterFn && !filterFn(item)) continue;
      selectedIds.add(item.id);
      taken++;
      stratumCounts[stratumName]++;
      selected.push({ item, stratum: stratumName, stratumRankIndex: taken - 1 });
    }
    return taken;
  };

  // 1. Global multi-region everyday staples first
  takeFromPool(globalPool, quotas.global, 'global');

  // 2. India everyday packaged foods (protected quota)
  takeFromPool(indiaPool, quotas.india, 'india');

  // 3. US / Canada / AU / NZ
  takeFromPool(naPool, quotas.naOceania, 'naOceania');

  // 4. UK & Europe with strict per-country cap (Francophone-only bundles count toward France)
  const europeCountryCap = Math.max(1, Math.ceil(quotas.europe * europeSingleCountryCapFraction));
  const europeCountryCounts = new Map();
  takeFromPool(europePool, quotas.europe, 'europe', (item) => {
    const country = primaryEuropeCountry(item.countries);
    if (!country) return true;
    const isMultiNonFrancophone = item.countries.length >= 3 && !isFrancophoneOnly(item.countries);
    if (isMultiNonFrancophone) return true;
    const count = europeCountryCounts.get(country) ?? 0;
    if (count >= europeCountryCap) return false;
    europeCountryCounts.set(country, count + 1);
    return true;
  });

  // 5. Rest of World (East/SE Asia, Latin America, MENA, Africa)
  takeFromPool(restPool, quotas.rest, 'rest');

  // 6. Fill any remaining capacity up to `limit` with country-capped overflow so one
  // high-scan country (e.g. France) doesn't dominate leftover capacity at large limits (e.g. 100k).
  if (selected.length < limit) {
    const remaining = items.filter((item) => !selectedIds.has(item.id)).sort(byScoreDesc);
    const overflowQuota = limit - selected.length;
    const overflowCountryCap = Math.max(1, Math.ceil(overflowQuota * overflowSingleCountryCapFraction));
    const overflowCountryCounts = new Map();
    takeFromPool(remaining, overflowQuota, 'overflow', (item) => {
      const country = primaryEuropeCountry(item.countries) ?? item.countries[0] ?? null;
      if (!country) return true;
      const count = overflowCountryCounts.get(country) ?? 0;
      if (count >= overflowCountryCap) return false;
      overflowCountryCounts.set(country, count + 1);
      return true;
    });
    // If caps still left slots open, fill strictly remaining capacity
    if (selected.length < limit) {
      takeFromPool(remaining, limit - selected.length, 'overflow');
    }
  }

  const maxScansLog = Math.max(1, Math.log1p(selected.reduce((m, s) => Math.max(m, s.item.uniqueScans), 1)));
  const stratumTotals = { ...stratumCounts };

  const scored = selected.map(({ item, stratum, stratumRankIndex }) => {
    const stratumTotal = Math.max(1, stratumTotals[stratum] ?? 1);
    const stratumPercentile = 1 - stratumRankIndex / stratumTotal;
    const globalScanNorm = Math.min(1, Math.log1p(item.uniqueScans) / maxScansLog);
    const multiRegionNorm = Math.min(1, distinctMacroRegions(item.countries) / 3);
    const completenessNorm = (item.optionalPresent / 7) * 0.7 + (item.units.length > 0 ? 0.3 : 0);
    const globalBrandBoost = GLOBAL_BRAND_SLUGS.has(normalizeBrandSlug(item.brand)) ? 0.08 : 0;

    const rawScore =
      0.42 * stratumPercentile +
      0.24 * globalScanNorm +
      0.18 * multiRegionNorm +
      0.16 * completenessNorm +
      globalBrandBoost;

    const quality_score = Number(Math.max(0.1, Math.min(1, rawScore)).toFixed(4));
    return {
      ...item,
      stratum,
      quality_score,
    };
  });

  scored.sort((a, b) => b.quality_score - a.quality_score || b.uniqueScans - a.uniqueScans || a.id.localeCompare(b.id));

  return {
    items: scored,
    stats: {
      targetLimit: limit,
      selectedCount: scored.length,
      stratumCounts,
    },
  };
}
