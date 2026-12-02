import { REQUIRED_NUTRIENTS } from '../../pack-builder/src/index.ts';
import { key, number, nutrients, NUTRIENTS } from './sources.mjs';

const MASS = new Map([
  ['g', 1], ['gram', 1], ['grams', 1], ['kg', 1000], ['kilogram', 1000], ['kilograms', 1000],
  ['mg', 0.001], ['milligram', 0.001], ['milligrams', 0.001], ['ounces', 28.349523125],
  ['ounce', 28.349523125], ['oz', 28.349523125], ['lbs', 453.59237], ['lb', 453.59237],
  ['pounds', 453.59237], ['pound', 453.59237],
]);

function amount(text) {
  const normalized = text.replace(/([0-9])([¼½¾⅓⅔⅛⅜⅝⅞])/g, '$1 $2')
    .normalize('NFKC').replaceAll('⁄', '/').trim();
  const match = normalized.match(/^(?:(\d+)\s+)?(\d+)\/(\d+)$/);
  if (match) return Number(match[3]) ? Number(match[1] ?? 0) + Number(match[2]) / Number(match[3]) : null;
  return number(normalized);
}

export function explicitMass(line) {
  const parsedLine = line.quantity ? null : line.raw.match(
    /^([\d\s./⁄¼½¾⅓⅔⅛⅜⅝⅞]+)\s*(table\s*spoons?|tea\s*spoons?|[a-z]+)\s+(?:of\s+)?(.+)$/i,
  );
  const quantity = amount(line.quantity || parsedLine?.[1] || '');
  const unit = key(line.unit || parsedLine?.[2] || '');
  const grams = quantity * (MASS.get(unit) ?? 0);
  const volume = /^(?:tea\s*spoons?|table\s*spoons?|tsp|tbsp|cups?|ml|millilit(?:er|re)s?|lit(?:er|re)s?)$/.test(unit);
  const name = (grams > 0 || volume) ? parsedLine?.[3] ?? line.name : line.name;
  return { grams: grams > 0 && Number.isFinite(grams) ? grams : null, name };
}

function reversedName(name) {
  return name.includes(',') ? name.split(',').reverse().map(part => part.trim()).join(' ') : name;
}

function indexName(index, name, id) {
  const normalized = key(name);
  if (!normalized) return;
  const shortlist = index.get(normalized) ?? new Set();
  shortlist.add(id);
  index.set(normalized, shortlist);
}

export function ingredientIndex(profiles) {
  const exact = new Map();
  const terms = new Map();
  for (const profile of profiles) {
    for (const name of [profile.name, reversedName(profile.name), ...profile.aliases]) {
      indexName(exact, name, profile.id);
      for (const term of key(name).split(' ').filter(word => word.length >= 3)) indexName(terms, term, profile.id);
    }
  }
  return { exact, terms, byId: new Map(profiles.map(profile => [profile.id, profile])) };
}

const COOKED = /\b(cooked|boiled|steamed|fried|roasted|baked|grilled|stewed|canned|processed)\b/i;

export function matchIngredient(line, index, suggest = false) {
  const { grams, name } = explicitMass(line);
  const normalized = key(name);
  const cooked = COOKED.test(line.state) || COOKED.test(name);
  const compatible = id => !cooked || COOKED.test(index.byId.get(id).name);
  const exact = [...(index.exact.get(normalized) ?? [])].filter(compatible);
  const profileId = exact.length === 1 ? exact[0] : null;
  if (profileId || !suggest) return { grams, name, profileId, candidates: [] };
  const scores = new Map();
  for (const term of new Set(normalized.split(' '))) {
    for (const id of index.terms.get(term) ?? []) {
      if (compatible(id)) scores.set(id, (scores.get(id) ?? 0) + 1);
    }
  }
  const candidates = [...new Set([...exact, ...[...scores.keys()].sort((a, b) =>
    scores.get(b) - scores.get(a) || a.localeCompare(b))])].slice(0, 8);
  return { grams, name, profileId, candidates };
}

export function ingredientEvidence(lines, index, reviewed = {}, suggest = false) {
  return lines.map((line, position) => {
    const match = matchIngredient(line, index, suggest);
    const override = reviewed[position];
    if (override?.profileId && !index.byId.has(override.profileId)) {
      throw new Error(`Unknown reviewed ingredient profile: ${override.profileId}`);
    }
    if (override && override.raw !== line.raw) {
      throw new Error(`Reviewed ingredient does not match source line ${position}: ${line.raw}`);
    }
    return { ...line, ...match, position,
      profileId: override?.profileId ?? match.profileId,
      grams: override?.grams ?? match.grams,
      review: override ?? null,
    };
  });
}

function nutrientTotals(lines, index) {
  return nutrients(lines, (ingredients, name) => {
    let total = 0;
    for (const line of ingredients) {
      const value = index.byId.get(line.profileId).per100g[name];
      if (value === null) return null;
      total += value * (line.grams / 100) * (line.review?.retention?.[name] ?? 1);
    }
    return total;
  });
}

function scale(totals, divisor) {
  return nutrients(totals, (values, name) => values[name] === null ? null : values[name] / divisor);
}

function hasCore(values) {
  return REQUIRED_NUTRIENTS.every(name => number(values[name]) !== null) && values.kcal > 0;
}

const METHOD_REVIEW = /\b(fry|fried|frying|pakora|pakoras|bhajiya|samosa|samosas|poori|puri|jalebi)\b/i;

export function calculate(recipe, lines, index, review = {}) {
  const servings = review.servings ?? recipe.servings;
  const yieldGrams = review.cookedYieldG ?? null;
  const issues = [];
  if (!lines.length) issues.push('no ingredient lines');
  if (lines.some(line => !line.profileId)) issues.push('ingredient profile missing');
  if (lines.some(line => line.grams === null)) issues.push('ingredient weight missing');
  if (METHOD_REVIEW.test(recipe.name) && !review.preparationReviewed) issues.push('frying or oil uptake needs review');
  if (!yieldGrams && !servings) issues.push('cooked yield and serving count missing');

  if (review.publishedNutrition) {
    const { values, basis, servingGrams } = review.publishedNutrition;
    return { method: 'source_recipe_nutrition', basis, values, servingGrams: servingGrams ?? null, issues,
      assumptions: ['Nutrition from the cited recipe for this exact variant.'],
    };
  }

  if (issues.length === 0) {
    const divisor = yieldGrams ? yieldGrams / 100 : servings;
    const values = scale(nutrientTotals(lines, index), divisor);
    if (hasCore(values) && (!yieldGrams || (
      values.kcal <= 900 && values.protein_g + values.carbs_g + values.fat_g <= 101
    ))) {
      return { method: 'ingredient_sum', basis: yieldGrams ? 'per_100g' : 'per_serving', values, issues,
        servingGrams: yieldGrams && servings ? yieldGrams / servings : null,
        assumptions: ['Sums edible ingredient weights. Retention defaults to 1 unless a reviewed factor is recorded.'],
      };
    }
    issues.push('calculated energy or macros are missing or implausible');
  }

  const estimate = recipe.estimate;
  if (servings && estimate?.coverage === 1 && hasCore(estimate.totals)) {
    return { method: 'published_estimate', basis: 'per_serving', values: scale(estimate.totals, servings),
      servingGrams: null, issues, assumptions: ['Published whole-dish estimate divided by the stated serving count.'],
    };
  }
  return { method: 'unresolved', basis: null, values: null, servingGrams: null, issues, assumptions: [] };
}

export function assessCoverage(entries) {
  const seen = new Set();
  const core = new Set();
  const allNutrients = new Set();
  const calculated = new Set();
  for (const { dishId, result } of entries) {
    seen.add(dishId);
    if (result.values) {
      core.add(dishId);
      if (NUTRIENTS.every(name => result.values[name] !== null)) allNutrients.add(dishId);
    }
    if (result.method === 'ingredient_sum' || result.method === 'standard_recipe_estimate') calculated.add(dishId);
  }
  return { dishNames: seen.size, core: core.size, all11: allNutrients.size, calculated: calculated.size };
}
