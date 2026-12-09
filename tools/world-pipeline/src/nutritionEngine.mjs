import { z } from 'zod';
import { PACK_NUTRIENTS } from './referenceDb.mjs';

export const ALLOWED_CATEGORIES = [
  'main_dish', 'curry_stew', 'pasta_noodle', 'rice_grain', 'soup',
  'salad', 'bread_baked', 'breakfast', 'appetizer_snack', 'dessert_sweet',
  'beverage', 'sauce_condiment', 'side_dish',
];

export const ALLOWED_METHODS = [
  'baked_roasted', 'simmered_stew', 'sauteed', 'deep_fried', 'shallow_fried',
  'grilled', 'boiled', 'steamed', 'raw_or_blended', 'unknown',
];

export const ALLOWED_ROLES = [
  'consumed',
  'deep_fry_bath',
  'shallow_fry_oil',
  'marinade_discarded',
  'brine_discarded',
  'water_or_ice',
  'garnish_optional',
  'duplicate_line',
];

export const ingredientSpecSchema = z.object({
  source_index: z.number().int().nonnegative(),
  raw: z.string().min(1),
  role: z.enum(ALLOWED_ROLES),
  profile_id: z.string().nullable().optional().transform(v => (v && v.trim() ? v.trim() : null)),
  grams: z.number().finite().nonnegative().default(0),
  portion_note: z.string().optional().default('').transform(s => s.slice(0, 200)),
});

export const submissionSpecSchema = z.object({
  servings: z.number().finite().positive().max(1000),
  category: z.enum(ALLOWED_CATEGORIES),
  cooking_method: z.enum(ALLOWED_METHODS),
  unmeasured_salt: z.boolean().default(false),
  ingredients: z.array(ingredientSpecSchema).min(1),
  notes: z.string().optional().default('').transform(s => s.slice(0, 400)),
});

const BULK_YIELD_UNIT_RE = /\b(?:loaf|loaves|cake|cakes|pie|pies|tart|tarts|pan|pans|pot|pots|batch|batches|recipe|recipes|jar|jars|bottle|bottles|pitcher|pitchers|bowl|bowls|gallon|gallons|gal|quart|quarts|qt|pint|pints|pt|liter|liters|litre|litres|cup|cups|lb|lbs|pound|pounds|kg|kilogram|kilograms|oz|ounce|ounces|gram|grams|dozen|sheet|sheets|tray|trays|casserole|casseroles|pizza|pizzas|quiche|cheesecake|bundt|braid|stollen|strudel|log|tin|tins|tub|tubs|can|cans|box|boxes|container|containers|crust|crusts|shell|shells|slab|slabs|rack|racks|whole|half\s+gallon)\b/i;

function isBulkContainerYield(recipe) {
  if (recipe.allow_servings_override) return true;
  const stated = String(recipe.stated_servings || '').trim();
  const archYield = String(recipe.archive_yield || '').trim();
  // If stated/archive yield names a container, weight, or volume unit (not person servings), do not lock servings to the container count.
  if (stated && BULK_YIELD_UNIT_RE.test(stated) && !/\b(?:servings?|serves?|people|persons?|portions?)\b/i.test(stated)) {
    return true;
  }
  if (!stated && archYield && BULK_YIELD_UNIT_RE.test(archYield) && !/\b(?:servings?|serves?|people|persons?|portions?)\b/i.test(archYield)) {
    return true;
  }
  return false;
}

function roundNut(name, val) {
  if (!Number.isFinite(val)) return null;
  if (val < 0) return 0;
  if (name === 'kcal' || name === 'sodium_mg' || name === 'calcium_mg' || name === 'potassium_mg') {
    return Math.round(val * 10) / 10;
  }
  return Math.round(val * 100) / 100;
}

/**
 * Pure deterministic 11-nutrient physics & math engine.
 * Culinary judgment belongs to the tool-using DeepSeek agent; this engine strictly
 * enforces universal math, conservation of mass, macro bounds, Atwater consistency,
 * retention physics, and numeric archive sanity checks.
 */
export function calculateAndVerifyRow(recipe, rawSpec, refDb, options = {}) {
  const parsed = submissionSpecSchema.safeParse(rawSpec);
  if (!parsed.success) {
    return {
      verified: false,
      errors: parsed.error.issues.map(i => `schema_error: ${i.path.join('.')}: ${i.message}`),
      warnings: [],
    };
  }
  const spec = parsed.data;
  const errors = [];
  const warnings = [];
  const assumptions = [];

  // 1. Numeric serving-count fidelity (agent cannot alter verified person-serving counts,
  //    but MAY infer realistic single-person servings when source yield is a bulk container/weight/volume unit)
  const allowedServings = [];
  if (!isBulkContainerYield(recipe)) {
    if (Number.isFinite(recipe.servings) && recipe.servings > 0) allowedServings.push(recipe.servings);
    if (recipe.archive_yield_conflict && Number.isFinite(recipe.archive_servings) && recipe.archive_servings > 0) {
      allowedServings.push(recipe.archive_servings);
    }
  }
  if (allowedServings.length > 0) {
    const matchesAny = allowedServings.some(s => Math.abs(spec.servings - s) / s <= 0.02);
    if (!matchesAny) {
      errors.push(`serving_fidelity_error: spec.servings (${spec.servings}) must match verified source servings (${allowedServings.join(' or ')}). Do not alter stated servings; reject if the source yield is genuinely broken.`);
    }
  }

  // 2. Source-index completeness & duplicate-component guard
  const sourceLines = Array.isArray(recipe.ingredients) ? recipe.ingredients : [];
  const seenIndices = new Set();
  const seenComponentKeys = new Set();
  for (const it of spec.ingredients) {
    if (it.source_index >= sourceLines.length) {
      errors.push(`invalid_source_index: ${it.source_index} out of bounds (source has ${sourceLines.length} lines)`);
      continue;
    }
    seenIndices.add(it.source_index);
    const compKey = `${it.source_index}|${it.profile_id || ''}|${it.role || ''}`;
    if (seenComponentKeys.has(compKey)) {
      errors.push(`duplicate_component: source_index ${it.source_index} submitted duplicate profile "${it.profile_id}" (role=${it.role}). Merge quantities into one component instead of double-counting.`);
    }
    seenComponentKeys.add(compKey);
  }
  for (let i = 0; i < sourceLines.length; i++) {
    if (!seenIndices.has(i) && String(sourceLines[i] || '').trim()) {
      errors.push(`missing_source_line: source_index ${i} ("${sourceLines[i]}") was not accounted for in ingredients`);
    }
  }

  // 3. Validate every profile_id exists in USDA SR Legacy / IFCT 2017 and active grams > 0
  for (const it of spec.ingredients) {
    const needsProfile = it.role === 'consumed' || it.role === 'marinade_discarded' || it.role === 'deep_fry_bath' || it.role === 'shallow_fry_oil';
    if (needsProfile) {
      if (!it.profile_id || !refDb.getFood(it.profile_id)) {
        errors.push(`invalid_profile_id: "${it.profile_id}" for "${it.raw}" does not exist in USDA SR Legacy / IFCT 2017. Use action="search" to find a real ID.`);
      }
      if ((it.role === 'consumed' || it.role === 'marinade_discarded') && !(it.grams > 0)) {
        errors.push(`invalid_grams: "${it.raw}" (role=${it.role}) must have grams > 0`);
      }
    }
  }

  if (errors.length) {
    return { verified: false, errors, warnings };
  }

  // 4. Apply explicit retention physics deterministically
  let unmeasuredSalt = Boolean(spec.unmeasured_salt);
  let rawSolidFoodGrams = 0;
  let explicitFatGrams = 0;
  let explicitWaterGrams = 0;
  const effectiveItems = [];
  const fryBaths = [];
  const shallowOils = [];

  for (const it of spec.ingredients) {
    const sourceRaw = sourceLines[it.source_index] ?? it.raw;
    if (it.role === 'brine_discarded') {
      unmeasuredSalt = true;
      assumptions.push(`Excluded discarded brine "${sourceRaw}" and marked sodium_mg unknown.`);
      continue;
    }
    if (it.role === 'water_or_ice') {
      explicitWaterGrams += it.grams;
      continue;
    }
    if (it.role === 'garnish_optional' || it.role === 'duplicate_line') {
      continue;
    }
    if (it.role === 'deep_fry_bath') {
      fryBaths.push({ ...it, sourceRaw });
      continue;
    }
    if (it.role === 'shallow_fry_oil') {
      shallowOils.push({ ...it, sourceRaw });
      continue;
    }
    if (it.role === 'marinade_discarded') {
      const retained = it.grams * 0.18;
      effectiveItems.push({ ...it, sourceRaw, effectiveGrams: retained });
      assumptions.push(`Applied 18% surface retention to discarded marinade "${sourceRaw}" (${retained.toFixed(1)} g).`);
      continue;
    }
    // role === 'consumed'
    const p = refDb.getFood(it.profile_id);
    effectiveItems.push({ ...it, sourceRaw, effectiveGrams: it.grams });
    const isPureFat = (p.values.fat_g ?? 0) >= 75;
    if (isPureFat) explicitFatGrams += it.grams;
    else if ((p.values.water_g ?? 0) < 92) rawSolidFoodGrams += it.grams;
  }

  // Deep-fry / shallow-fry absorption physics (if grams > 0 was provided on the bath line, never absorb more than listed!)
  if (fryBaths.length > 0 && rawSolidFoodGrams > 0) {
    const oilId = fryBaths[0].profile_id;
    const perServSolid = rawSolidFoodGrams / spec.servings;
    const perServAbsorb = Math.min(24, Math.max(0.5, perServSolid * 0.11));
    let totalAbsorb = perServAbsorb * spec.servings;
    if (fryBaths[0].grams > 0 && totalAbsorb > fryBaths[0].grams) {
      totalAbsorb = fryBaths[0].grams;
    }
    const finalPerServ = totalAbsorb / spec.servings;
    effectiveItems.push({
      source_index: fryBaths[0].source_index,
      sourceRaw: fryBaths[0].sourceRaw,
      raw: `[absorbed deep-fry oil from: ${fryBaths[0].sourceRaw}]`,
      role: 'deep_fry_bath',
      profile_id: oilId,
      grams: totalAbsorb,
      effectiveGrams: totalAbsorb,
      portion_note: 'USDA 11% deep-fry absorption model',
    });
    assumptions.push(`Modeled deep-frying oil absorption at ${finalPerServ.toFixed(1)} g/serving (~11% of raw solid mass).`);
  } else if (
    options.modelImplicitDeepFry &&
    spec.cooking_method === 'deep_fried' &&
    fryBaths.length === 0 &&
    (explicitFatGrams / spec.servings) < 4 &&
    rawSolidFoodGrams > 0 &&
    refDb.getFood('fdc:172336')
  ) {
    const perServSolid = rawSolidFoodGrams / spec.servings;
    const perServAbsorb = Math.min(24, Math.max(0.5, perServSolid * 0.11));
    const totalAbsorb = perServAbsorb * spec.servings;
    effectiveItems.push({
      source_index: -1,
      sourceRaw: '[modeled deep-frying oil]',
      raw: '[modeled deep-frying oil]',
      role: 'deep_fry_bath',
      profile_id: 'fdc:172336',
      grams: totalAbsorb,
      effectiveGrams: totalAbsorb,
      portion_note: 'USDA 11% implicit deep-fry absorption model',
    });
    assumptions.push(`Modeled implicit deep-frying oil absorption at ${perServAbsorb.toFixed(1)} g/serving (~11% of raw solid mass).`);
  } else if (shallowOils.length > 0 && (explicitFatGrams / spec.servings) < 4 && rawSolidFoodGrams > 0) {
    const oilId = shallowOils[0].profile_id;
    const perServSolid = rawSolidFoodGrams / spec.servings;
    const perServAbsorb = Math.min(12, Math.max(0.3, perServSolid * 0.055));
    let totalAbsorb = perServAbsorb * spec.servings;
    if (shallowOils[0].grams > 0 && totalAbsorb > shallowOils[0].grams) {
      totalAbsorb = shallowOils[0].grams;
    }
    const finalPerServ = totalAbsorb / spec.servings;
    effectiveItems.push({
      source_index: shallowOils[0].source_index,
      sourceRaw: shallowOils[0].sourceRaw,
      raw: `[absorbed shallow-fry oil from: ${shallowOils[0].sourceRaw}]`,
      role: 'shallow_fry_oil',
      profile_id: oilId,
      grams: totalAbsorb,
      effectiveGrams: totalAbsorb,
      portion_note: 'USDA 5.5% shallow-fry absorption model',
    });
    assumptions.push(`Modeled shallow-frying oil absorption at ${finalPerServ.toFixed(1)} g/serving (~5.5% of raw solid mass).`);
  }

  // 5. Sum all 11 nutrients + water_g + alcohol_g deterministically
  const totals = Object.fromEntries([...PACK_NUTRIENTS, 'water_g', 'alcohol_g'].map(k => [k, 0]));
  const massCov = Object.fromEntries(PACK_NUTRIENTS.map(k => [k, 0]));
  let totalEffectiveGrams = 0;

  for (const it of effectiveItems) {
    const p = refDb.getFood(it.profile_id);
    const g = it.effectiveGrams;
    const factor = g / 100;
    totalEffectiveGrams += g;
    for (const nut of PACK_NUTRIENTS) {
      const v = p.values[nut];
      if (v !== null && Number.isFinite(v)) {
        totals[nut] += v * factor;
        massCov[nut] += g;
      }
    }
    totals.water_g += (p.values.water_g ?? 0) * factor;
    totals.alcohol_g += (p.values.alcohol_g ?? 0) * factor;
  }

  if (totalEffectiveGrams <= 0) {
    return {
      verified: false,
      errors: ['empty_recipe: no caloric or solid ingredients remained after role filtering'],
      warnings,
    };
  }

  // 6. Water-physics cooked yield (dry solids NEVER shrink -> massOverServing === 0 guaranteed!)
  const evapRate = {
    raw_or_blended: 0.0,
    steamed: 0.04,
    boiled: 0.06,
    simmered_stew: 0.12,
    sauteed: 0.16,
    baked_roasted: 0.16,
    shallow_fried: 0.18,
    grilled: 0.22,
    deep_fried: 0.24,
    unknown: 0.10,
  }[spec.cooking_method] ?? 0.10;

  // Estimate hydration absorbed by dry grains/pasta/legumes when cooked wet
  let dryHydrationG = 0;
  for (const it of effectiveItems) {
    const p = refDb.getFood(it.profile_id);
    const g = it.effectiveGrams;
    const isDryCarb = (p.values.water_g ?? 100) < 16 && (p.values.carbs_g ?? 0) > 45;
    if (!isDryCarb) continue;
    const nL = p.name.toLowerCase();
    const isPastaOrRiceOrBean = /\b(?:rice|pasta|noodle|spaghetti|macaroni|couscous|quinoa|oat|barley|lentil|bean|gram|dal|pea|chickpea|bulgur|millet|semolina|vermicelli|tapioca)\b/.test(nL) && !/\b(?:cooked|boiled|canned|flour|bread|cracker|chip|puffed)\b/.test(nL);
    const isFlour = /\bflour\b/.test(nL);
    if (isPastaOrRiceOrBean && spec.cooking_method !== 'raw_or_blended') {
      dryHydrationG += g * (spec.cooking_method === 'deep_fried' ? 0.5 : 1.35);
    } else if (isFlour && (spec.category === 'bread_baked' || spec.category === 'breakfast' || spec.category === 'pasta_noodle')) {
      dryHydrationG += g * 0.45;
    }
  }

  const totalSolidsG = Math.max(0, totalEffectiveGrams - totals.water_g);
  const netExplicitWaterG = Math.max(0, explicitWaterGrams - dryHydrationG * 0.75);
  const retainedWaterG = (totals.water_g + dryHydrationG + netExplicitWaterG) * (1 - evapRate);
  let totalCookedG = totalSolidsG + retainedWaterG;

  // Hard physical floor: cooked weight can NEVER be less than dry macronutrient mass * 1.03
  const minPhysicalTotalG = (totals.protein_g + totals.carbs_g + totals.fat_g) * 1.03;
  if (totalCookedG < minPhysicalTotalG) totalCookedG = minPhysicalTotalG;

  const servingG = Math.round((totalCookedG / spec.servings) * 10) / 10;

  // 7. Compute per-serving 11 nutrients cleanly
  const perServing = {};
  for (const nut of PACK_NUTRIENTS) {
    if (nut === 'sodium_mg' && unmeasuredSalt) {
      perServing[nut] = null;
      continue;
    }
    const isReq = nut === 'kcal' || nut === 'protein_g' || nut === 'carbs_g' || nut === 'fat_g';
    const cov = massCov[nut] / totalEffectiveGrams;
    if (!isReq && cov < 0.75) {
      perServing[nut] = null;
      continue;
    }
    perServing[nut] = roundNut(nut, totals[nut] / spec.servings);
  }

  // Universal math invariant: sat_fat_g <= fat_g
  if (perServing.sat_fat_g !== null && perServing.sat_fat_g > perServing.fat_g) {
    if (perServing.sat_fat_g - perServing.fat_g <= 0.3) perServing.sat_fat_g = perServing.fat_g;
    else errors.push(`physics_error: sat_fat_g (${perServing.sat_fat_g}) > fat_g (${perServing.fat_g})`);
  }

  // Universal math invariant: fiber_g + sugar_g <= carbs_g
  if (perServing.fiber_g !== null && perServing.fiber_g > perServing.carbs_g) {
    perServing.fiber_g = perServing.carbs_g;
  }
  if (perServing.sugar_g !== null && perServing.sugar_g > perServing.carbs_g) {
    perServing.sugar_g = perServing.carbs_g;
  }
  if (perServing.fiber_g !== null && perServing.sugar_g !== null && perServing.fiber_g + perServing.sugar_g > perServing.carbs_g) {
    const excess = (perServing.fiber_g + perServing.sugar_g) - perServing.carbs_g;
    if (excess <= 2.0) {
      const scale = perServing.carbs_g / (perServing.fiber_g + perServing.sugar_g);
      perServing.fiber_g = roundNut('fiber_g', perServing.fiber_g * scale);
      perServing.sugar_g = roundNut('sugar_g', Math.max(0, perServing.carbs_g - perServing.fiber_g));
    } else {
      errors.push(`physics_error: fiber_g (${perServing.fiber_g}) + sugar_g (${perServing.sugar_g}) exceeds carbs_g (${perServing.carbs_g}) by ${excess.toFixed(1)} g`);
    }
  }

  // Universal conservation of mass: macro mass <= serving_g
  const macroSumG = perServing.protein_g + perServing.carbs_g + perServing.fat_g;
  if (macroSumG > servingG + 0.05) {
    errors.push(`physics_error: macro mass (${macroSumG.toFixed(1)} g) exceeds serving_g (${servingG} g)`);
  }

  // Universal Atwater consistency (including alcohol 7 kcal/g)
  const alcServ = totals.alcohol_g / spec.servings;
  const fibServ = perServing.fiber_g ?? 0;
  const atwaterLow = 4 * perServing.protein_g + 4 * Math.max(0, perServing.carbs_g - fibServ) + 1.5 * fibServ + 9 * perServing.fat_g + 6.5 * alcServ;
  const atwaterHigh = 4 * perServing.protein_g + 4 * perServing.carbs_g + 9 * perServing.fat_g + 7.2 * alcServ;
  if (perServing.kcal < atwaterLow * 0.72 - 15 || perServing.kcal > atwaterHigh * 1.28 + 15) {
    errors.push(`atwater_mismatch: kcal=${perServing.kcal} outside expected [${atwaterLow.toFixed(0)}, ${atwaterHigh.toFixed(0)}]`);
  }

  // 8. Pure physics energy-density ceiling (pure fat is ~900 kcal/100g; nothing edible can exceed it)
  const kcalPer100g = (perServing.kcal * 100) / servingG;
  if (kcalPer100g > 900) {
    errors.push(`physics_error: energy density ${kcalPer100g.toFixed(0)} kcal/100g exceeds pure fat limit (900 kcal/100g).`);
  }

  const verified = errors.length === 0;
  return {
    verified,
    errors,
    warnings,
    assumptions,
    result: {
      servings: spec.servings,
      serving_g: servingG,
      kcal_per_100g: Math.round(kcalPer100g * 10) / 10,
      category: spec.category,
      cooking_method: spec.cooking_method,
      unmeasured_salt: unmeasuredSalt,
      per_serving: perServing,
      components: effectiveItems.map(it => ({
        source_index: it.source_index,
        source_raw: it.sourceRaw,
        raw: it.sourceRaw,
        role: it.role,
        profile_id: it.profile_id,
        profile_name: refDb.getFood(it.profile_id)?.name || null,
        grams: Math.round(it.effectiveGrams * 10) / 10,
        portion_note: it.portion_note,
      })),
      all_dispositions: spec.ingredients.map(it => ({
        source_index: it.source_index,
        source_raw: sourceLines[it.source_index] ?? it.raw,
        role: it.role,
        profile_id: it.profile_id,
        profile_name: it.profile_id ? (refDb.getFood(it.profile_id)?.name || null) : null,
        submitted_grams: Math.round(it.grams * 10) / 10,
        portion_note: it.portion_note,
      })),
    },
  };
}
