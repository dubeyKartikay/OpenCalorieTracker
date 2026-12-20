import {
  allowsHighPotassium,
  allowsHighSodium,
  allowsZeroCalories,
  isBeverageProduct,
  isSolidOnlyCategory,
  mapCategory,
} from './normalize.mjs';

function finiteNonNegative(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function roundNutrient(value, decimals = 2) {
  if (value === null) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Normalize OFF nutriments from either:
 * - Parquet `list<struct>`: [{ name, "100g", serving, unit, ... }]
 * - JSONL flat object: { "energy-kcal_100g": ..., "proteins_100g": ..., ... }
 */
function buildNutrimentAccessor(nutriments) {
  if (Array.isArray(nutriments)) {
    const byName = new Map();
    for (const entry of nutriments) {
      if (!entry || typeof entry.name !== 'string') continue;
      byName.set(entry.name.toLowerCase(), entry);
    }
    return {
      get(key, suffix) {
        const entry = byName.get(key);
        if (!entry) return null;
        return finiteNonNegative(entry[suffix]);
      },
      hasAny(suffix) {
        for (const key of ['energy-kcal', 'energy-kj', 'energy', 'proteins', 'carbohydrates', 'fat']) {
          if (this.get(key, suffix) !== null) return true;
        }
        return false;
      },
    };
  }

  if (nutriments && typeof nutriments === 'object') {
    return {
      get(key, suffix) {
        return finiteNonNegative(nutriments[`${key}_${suffix}`]);
      },
      hasAny(suffix) {
        for (const key of ['energy-kcal', 'energy-kj', 'energy', 'proteins', 'carbohydrates', 'fat']) {
          if (this.get(key, suffix) !== null) return true;
        }
        return false;
      },
    };
  }

  return {
    get: () => null,
    hasAny: () => false,
  };
}

/**
 * Extract, normalize, and physics-validate the 11 OCT pack nutrients.
 * Preserves NULL != 0 strictly for optional nutrients.
 * Returns `{ ok: true, basis, nutrients, optionalPresent }` or `{ ok: false, reason }`.
 */
export function extractAndValidateNutrition(row, displayName) {
  if (row.no_nutrition_data === true) {
    return { ok: false, reason: 'no_nutrition_data_flag' };
  }

  const accessor = buildNutrimentAccessor(row.nutriments);
  const category = mapCategory(row.categories_tags);
  const declaration = typeof row.nutrition_data_per === 'string'
    ? row.nutrition_data_per.toLowerCase().replace(/\s+/g, '')
    : '';

  const explicitMass = /(?:^|[^a-z])100g\b/.test(declaration);
  const explicitVolume = /(?:^|[^a-z])100ml\b/.test(declaration);

  const qtyUnit = typeof row.product_quantity_unit === 'string' ? row.product_quantity_unit.toLowerCase().trim() : '';
  const qtyText = typeof row.quantity === 'string' ? row.quantity : '';
  const volumePackage = ['ml', 'cl', 'l', 'dl'].includes(qtyUnit)
    || /\b\d+(?:[.,]\d+)?\s*(?:ml|cl|l)\b/i.test(qtyText);

  const hasHundred = accessor.hasAny('100g');
  const hasServing = accessor.hasAny('serving');
  if (!hasHundred && !hasServing) {
    return { ok: false, reason: 'missing_nutriments' };
  }

  const useServing = (declaration.includes('serving') && hasServing && !hasHundred)
    || (!hasHundred && hasServing);

  const solidOnly = isSolidOnlyCategory(category);
  const beverage = isBeverageProduct(displayName, category, row.categories_tags);
  // Prevent dry solid foods (biscuits, chips, pasta, cereals, cheese) from getting per_100ml
  // due to crowdsourced unit typos, while forcing clear beverages (Coke Zero, Seltzer, Milkshakes) to per_100ml.
  const isVolume = !useServing && !solidOnly && (
    beverage
    || explicitVolume
    || (!explicitMass && volumePackage)
  );
  const basis = useServing ? 'per_serving' : isVolume ? 'per_100ml' : 'per_100g';
  const suffix = useServing ? 'serving' : '100g';

  const rawKcal = accessor.get('energy-kcal', suffix);
  const rawKj = accessor.get('energy-kj', suffix) ?? accessor.get('energy', suffix);
  const kcal = rawKcal ?? (rawKj !== null ? rawKj / 4.184 : null);
  const protein_g = accessor.get('proteins', suffix);
  const carbs_g = accessor.get('carbohydrates', suffix);
  const fat_g = accessor.get('fat', suffix);

  if (kcal === null || protein_g === null || carbs_g === null || fat_g === null) {
    return { ok: false, reason: 'missing_core_macros' };
  }

  // Physics sanity checks for per-100g / per-100ml rows (kills broken crowdsourced rows).
  if (basis === 'per_100g' || basis === 'per_100ml') {
    if (kcal > 950) return { ok: false, reason: 'kcal_over_950' };
    if (protein_g > 100 || carbs_g > 100 || fat_g > 100) {
      return { ok: false, reason: 'macro_over_100' };
    }
    if (protein_g + carbs_g + fat_g > 106) {
      return { ok: false, reason: 'macro_sum_over_106' };
    }
    if (basis === 'per_100ml' && kcal > 650 && !/\boil\b/i.test(displayName ?? '')) {
      return { ok: false, reason: 'liquid_kcal_too_high' };
    }
    // Ready-to-drink soft drinks & energy drinks cannot exceed 70 kcal / 100ml (catches per-can/bottle entered as per-100ml).
    const isSyrupOrConcentrate = /\b(?:syrup|sirop|concentrate|cordial|squash|crush|mix|powder)\b/i.test(displayName ?? '');
    if (
      basis === 'per_100ml'
      && !isSyrupOrConcentrate
      && (category === 'Soft Drinks' || category === 'Energy Drinks')
      && kcal > 70
    ) {
      return { ok: false, reason: 'rtd_drink_kcal_too_high' };
    }
    // Plain / mineral water cannot have > 10 kcal / 100ml
    if (
      basis === 'per_100ml'
      && category === 'Water'
      && !/\b(?:vitamin|coconut|tonic|flavor|flavour|fruit|orange|lemon|lime|peach|berry|sweetened)\b/i.test(displayName ?? '')
      && kcal > 10
    ) {
      return { ok: false, reason: 'plain_water_kcal_too_high' };
    }
    // Pure zero/diet soft & energy drinks cannot have > 15 kcal / 100ml
    if (
      basis === 'per_100ml'
      && (category === 'Soft Drinks' || category === 'Energy Drinks' || category === 'Water')
      && /\b(?:zero\s+sugar|sugar\s*free|sugarfree|diet\s+coke|coke\s+zero|pepsi\s+max|red\s*bull\s+zero)\b/i.test(displayName ?? '')
      && kcal > 15
    ) {
      return { ok: false, reason: 'zero_drink_kcal_too_high' };
    }
  } else {
    if (kcal > 5000 || protein_g > 400 || carbs_g > 800 || fat_g > 400) {
      return { ok: false, reason: 'serving_values_extreme' };
    }
  }

  // Guard against crowdsourced all-zero placeholders on non-zero-cal foods.
  if (kcal === 0 && protein_g === 0 && carbs_g === 0 && fat_g === 0) {
    if (!allowsZeroCalories(displayName, row.categories_tags)) {
      return { ok: false, reason: 'suspicious_all_zero' };
    }
  }

  // Atwater consistency check (allows true alcoholic beverages, fiber, polyols, and label rounding).
  // IMPORTANT: never match "non-alcoholic-beverages" or "alcohol-free"!
  const isAlcoholic = Array.isArray(row.categories_tags) && row.categories_tags.some((t) => {
    if (typeof t !== 'string') return false;
    const slug = t.replace(/^[a-z]{2}:/i, '').toLowerCase().trim();
    if (slug.includes('non-alcoholic') || slug.includes('alcohol-free') || slug.includes('sans-alcool')) return false;
    return /^(?:alcoholic-beverages|beers|wines|ciders|spirits|liqueurs|aperitifs|cocktails|whiskeys|vodkas|rums|gins|tequilas)$/.test(slug);
  });
  if (!isAlcoholic) {
    const atwater = protein_g * 4 + carbs_g * 4 + fat_g * 9;
    const maxEnergy = Math.max(kcal, atwater);
    if (maxEnergy >= 30) {
      const diff = Math.abs(kcal - atwater);
      if (kcal > atwater + Math.max(45, atwater * 0.45)) {
        return { ok: false, reason: 'atwater_kcal_too_high' };
      }
      const rawFiber = accessor.get('fiber', suffix) ?? 0;
      const adjustedLow = Math.max(0, atwater - rawFiber * 2.5);
      if (diff > Math.max(50, maxEnergy * 0.45) && kcal < adjustedLow * 0.55) {
        return { ok: false, reason: 'atwater_kcal_too_low' };
      }
    }
  }

  // Optional nutrients (OFF stores normalized _100g / _serving values in grams for minerals/sodium/salt).
  let fiber_g = accessor.get('fiber', suffix);
  let sugar_g = accessor.get('sugars', suffix);
  let sat_fat_g = accessor.get('saturated-fat', suffix);
  const rawSodium = accessor.get('sodium', suffix);
  const rawSalt = accessor.get('salt', suffix);
  let sodium_mg = rawSodium !== null ? rawSodium * 1000 : rawSalt !== null ? rawSalt * 393.4 : null;
  let calcium_mg = accessor.get('calcium', suffix);
  if (calcium_mg !== null) calcium_mg *= 1000;
  let iron_mg = accessor.get('iron', suffix);
  if (iron_mg !== null) iron_mg *= 1000;
  let potassium_mg = accessor.get('potassium', suffix);
  if (potassium_mg !== null) potassium_mg *= 1000;

  // Null out biologically impossible / mg-entered-as-g optional nutrients rather than keeping 1000x typos.
  const LOW_SODIUM_CATEGORIES = new Set([
    'Breakfast Cereals', 'Chocolate & Candy', 'Sweet Snacks', 'Ice Cream & Desserts',
    'Milk & Dairy', 'Dairy & Yogurt', 'Plant-Based Milk', 'Soft Drinks', 'Energy Drinks',
    'Water', 'Juices & Drinks', 'Tea & Coffee', 'Protein & Nutrition', 'Beverages', 'Biscuits & Cookies',
  ]);
  if (basis !== 'per_serving') {
    const maxSodium = allowsHighSodium(displayName, row.categories_tags)
      ? 40_000
      : LOW_SODIUM_CATEGORIES.has(category)
        ? 2_500
        : 6_000;
    const maxPotassium = allowsHighPotassium(displayName) ? 40_000 : 4_500;
    if (fiber_g !== null && (fiber_g > 100 || carbs_g + fiber_g > 106)) fiber_g = null;
    if (sugar_g !== null && (sugar_g > 100 || sugar_g > carbs_g + 2.5)) sugar_g = null;
    if (sat_fat_g !== null && (sat_fat_g > 100 || sat_fat_g > fat_g + 2.5)) sat_fat_g = null;
    if (sodium_mg !== null && sodium_mg > maxSodium) sodium_mg = null;
    if (calcium_mg !== null && calcium_mg > 2_500) calcium_mg = null;
    if (iron_mg !== null && iron_mg > 100) iron_mg = null;
    if (potassium_mg !== null && potassium_mg > maxPotassium) potassium_mg = null;
  }

  const nutrients = {
    kcal: roundNutrient(kcal, 1),
    protein_g: roundNutrient(protein_g, 2),
    carbs_g: roundNutrient(carbs_g, 2),
    fat_g: roundNutrient(fat_g, 2),
    fiber_g: roundNutrient(fiber_g, 2),
    sugar_g: roundNutrient(sugar_g, 2),
    sat_fat_g: roundNutrient(sat_fat_g, 2),
    sodium_mg: roundNutrient(sodium_mg, 1),
    calcium_mg: roundNutrient(calcium_mg, 1),
    iron_mg: roundNutrient(iron_mg, 2),
    potassium_mg: roundNutrient(potassium_mg, 1),
  };

  const optionalPresent = [
    nutrients.fiber_g,
    nutrients.sugar_g,
    nutrients.sat_fat_g,
    nutrients.sodium_mg,
    nutrients.calcium_mg,
    nutrients.iron_mg,
    nutrients.potassium_mg,
  ].filter((v) => v !== null).length;

  return {
    ok: true,
    basis,
    nutrients,
    optionalPresent,
  };
}
