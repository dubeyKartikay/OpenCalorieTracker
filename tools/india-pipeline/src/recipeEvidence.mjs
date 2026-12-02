import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { REQUIRED_NUTRIENTS, usdaDataset } from '../../pack-builder/src/index.ts';
import { explicitMass } from './nutrition.mjs';
import { NUTRIENTS, nutrients } from './sources.mjs';

export const MIN_MODEL_CONFIDENCE = 0.90;
const text = z.string().trim().min(1);
const positive = z.number().finite().positive();
const confidence = z.number().min(0).max(1);
const core = z.record(z.enum(REQUIRED_NUTRIENTS), z.number().finite().nonnegative());
const weight = z.tuple([text, positive]);
const unknown = z.array(z.enum(NUTRIENTS)).default([]);
const base = {
  source: z.url(),
  note: text,
  label: text.optional(),
  unknown,
};
const basis = z.strictObject({
  servings: positive.optional(),
  yieldGrams: positive.optional(),
}).refine(value => Boolean(value.servings) !== Boolean(value.yieldGrams),
  'Provide servings or finished grams');
const scenario = z.strictObject({
  basis: basis.optional(),
  grams: z.record(text, positive).default({}),
});
const estimateCheck = z.strictObject({
  note: text,
  scenarios: z.array(scenario).min(2).optional(),
  uncountedKcal: positive.optional(),
});
const calculationFields = {
  ...base, basis, estimated: z.boolean().default(false), estimateCheck: estimateCheck.optional(),
};
const tablePlan = z.strictObject({ ...calculationFields, mode: z.literal('table'), tableId: text,
  replace: z.record(text, z.union([weight, z.null()])).default({}),
  add: z.array(weight).default([]) });
const ingredientsPlan = z.strictObject({
  ...calculationFields, mode: z.literal('ingredients'), ingredients: z.array(weight).min(1),
  modelReview: z.strictObject({
    model: text, estimate: confidence, verification: confidence, note: text, proposedValues: core, reviewValues: core,
  }).optional(),
  measurements: z.array(z.strictObject({
    raw: text, id: text.optional(), grams: positive.optional(), low: positive.optional(),
    high: positive.optional(), measure: text.optional(), ignored: text.optional(),
    matchReview: z.strictObject({ model: text, note: text }).optional(),
  })).optional(),
});
const calculationPlan = z.discriminatedUnion('mode', [tablePlan, ingredientsPlan]);
const planSchema = z.discriminatedUnion('mode', [
  z.strictObject({ ...base, mode: z.literal('page'), tableId: text.optional(),
    labelValues: z.partialRecord(z.enum(NUTRIENTS), z.number().finite().nonnegative()).optional(),
    servingGrams: positive.optional(), servingDescription: text.optional(), fallback: calculationPlan.optional() }),
  tablePlan, ingredientsPlan,
]);
const profileSchema = z.strictObject({
  name: text, source: z.url(),
  values: z.partialRecord(z.enum(NUTRIENTS), z.number().finite().nonnegative()),
  carbBasis: z.enum(['total', 'available']).default('total'),
});
export const recipeEvidenceSchema = z.strictObject({
  profiles: z.record(text, z.union([text, profileSchema])),
  recipes: z.record(z.string().regex(/^(indic|recipedb):\d+$/), planSchema),
});

const PAGE_FIELDS = {
  kcal: 'calories', protein_g: 'proteinContent', carbs_g: 'carbohydrateContent', fat_g: 'fatContent',
  fiber_g: 'fiberContent', sugar_g: 'sugarContent', sat_fat_g: 'saturatedFatContent',
  sodium_mg: 'sodiumContent', calcium_mg: 'calciumContent', iron_mg: 'ironContent', potassium_mg: 'potassiumContent',
};
const TABLE_FIELDS = {
  kcal: 'Calories', protein_g: 'Protein', carbs_g: 'Carbohydrates', fat_g: 'Total Fat',
  fiber_g: 'Dietary Fiber', sugar_g: 'Sugar', sat_fat_g: 'Saturated Fat', sodium_mg: 'Sodium',
  calcium_mg: 'Calcium', iron_mg: 'Iron', potassium_mg: 'Potassium',
};
const json = async path => JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/, ''));
const hasCore = values => values.kcal > 0 && REQUIRED_NUTRIENTS.every(name =>
  Number.isFinite(values[name]) && values[name] >= 0);
const fdcSource = id => `https://fdc.nal.usda.gov/food-details/${id.replace('fdc:', '')}/nutrients`;

export function agreesWithCalculation(values, comparison) {
  return REQUIRED_NUTRIENTS.every(name => {
    const expected = values[name];
    const tolerance = name === 'kcal' ? Math.max(18, expected * 0.12) : Math.max(2, expected * 0.18);
    return Math.abs(expected - comparison[name]) <= tolerance;
  });
}

function parseLabelNumber(value, field) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^((?:\d{1,3}(?:,\d{3})+|\d+|(?=\.\d))(?:\.\d+)?)\s*(.*)$/);
  if (!match) return null;
  const unit = match[2].toLowerCase();
  const word = field.replace(/_.*$/, '');
  if (unit && !(field === 'kcal' ? /^(?:kcal|calories?)$/ : field.endsWith('_mg')
    ? new RegExp(`^(?:mg|milligrams?)(?: ${word})?$`)
    : new RegExp(`^(?:g|grams?)(?: ${word === 'carbs' ? 'carbohydrates?' : word})?$`)).test(unit)) return null;
  const parsed = Number(match[1].replaceAll(',', ''));
  return Number.isFinite(parsed) ? parsed : null;
}

export function foodTable(table) {
  const [head, ...rows] = table?.rows ?? [];
  if (!head || head.length < 4 || head.at(-2) !== 'Total' || head.at(-1) !== '1 serving') {
    throw new Error('Food.com table lacks explicit batch and serving columns');
  }
  const nameToRow = new Map(rows.filter(row => row.length === head.length)
    .map(row => [row[0].replace(/ \((?:g|mg)\)$/, ''), row]));
  const valuesAt = position => nutrients(nameToRow, (map, name) =>
    parseLabelNumber(map.get(TABLE_FIELDS[name])?.[position], name));
  return {
    serving: valuesAt(head.length - 1),
    columns: head.slice(1,-2).map((label,index) => ({ label, values: valuesAt(index+1) })),
  };
}

function component([key, grams], profiles) {
  const profile = profiles.get(key);
  if (!profile) throw new Error(`Unknown evidence ingredient: ${key}`);
  return { key, ...profile, grams,
    values: nutrients(profile.values, (values, name) =>
      Number.isFinite(values[name]) ? values[name] * grams / 100 : null) };
}

function correctedComponents(table, changes, add, profiles) {
  const unresolved = new Set(Object.keys(changes));
  const kept = [];
  for (const column of table.columns) {
    if (Object.hasOwn(changes, column.label)) {
      if (!unresolved.delete(column.label)) throw new Error(`Ambiguous correction to ${column.label}`);
      const replacement = changes[column.label];
      if (replacement) kept.push({ ...component(replacement, profiles), replaces: column.label });
    } else {
      if (!REQUIRED_NUTRIENTS.every(name => column.values[name] !== null)) {
        throw new Error(`Missing core coverage in ${column.label}; review or explicitly omit this line`);
      }
      kept.push(column);
    }
  }
  if (unresolved.size) throw new Error(`Source ingredient changed: ${[...unresolved].join(', ')}`);
  return [...kept, ...add.map(ingredient => component(ingredient, profiles))];
}

function labelConflict(table, card, source) {
  if (!table || !card) return [];
  return REQUIRED_NUTRIENTS.flatMap(name => {
    const published = parseLabelNumber(card.nutrition?.[PAGE_FIELDS[name]], name);
    const detailed = table.serving[name];
    if (published === null || detailed === null) return [];
    const tolerance = name === 'kcal'
      ? Math.max(15, 0.10 * Math.max(published, detailed))
      : Math.max(3, 0.15 * Math.max(published, detailed));
    return Math.abs(published - detailed) > tolerance
      ? [{ name, recipeCard: published, detailedTable: detailed, source }] : [];
  });
}

function omittedWeighedIngredients(table) {
  return (table?.columns ?? []).filter(({ label, values }) => {
    if (values.kcal !== null && !(values.kcal === 0 && label.includes('(0g)'))) return false;
    const { grams } = explicitMass({ raw: label, name: label, unit: '', quantity: '' });
    return grams >= 15;
  }).map(({ label }) => label);
}

function unresolved(plan, issues) {
  return { method: 'unresolved', basis: null, values: null, servingGrams: null, source: plan.source,
    assumptions: [plan.note], issues };
}

const divisorFor = basis => basis.servings ?? basis.yieldGrams / 100;

function checkEstimate(plan, components, kcal) {
  const review = plan.estimateCheck;
  if (!review) return { issue: 'standard recipe estimate needs reviewed assumptions' };
  const scenarios = review.scenarios ?? [];
  const values = scenarios.map(scenario => {
    for (const key of Object.keys(scenario.grams)) {
      if (components.filter(component => component.key === key).length !== 1) {
        throw new Error(`Estimate scenario must identify one ingredient: ${key}`);
      }
    }
    const basis = scenario.basis ?? plan.basis;
    if (Boolean(basis.servings) !== Boolean(plan.basis.servings)) {
      throw new Error('Estimate scenario must keep the same serving or weight basis');
    }
    const batchCalories = components.reduce((sum, component) => {
      const grams = Object.hasOwn(scenario.grams, component.key) ? scenario.grams[component.key] : undefined;
      return sum + component.values.kcal * (grams === undefined ? 1 : grams / component.grams);
    }, 0);
    return batchCalories / divisorFor(basis);
  });
  if (!values.length && !review.uncountedKcal) return { note: review.note };
  const low = Math.min(kcal, ...values);
  const high = Math.max(kcal, ...values) + (review.uncountedKcal ?? 0);
  const issue = Math.max(kcal - low, high - kcal) > 0.25 * kcal + 1e-8
    ? 'standard recipe estimate changes by more than 25% under reviewed assumptions' : null;
  return { note: review.note, low, high, issue };
}

export function resolveEvidence(plan, pages, tables, profiles, ingredientResult = null) {
  const snapshot = plan.tableId ? tables[plan.tableId] : null;
  if (plan.tableId) {
    const url = new URL(plan.source);
    if (!['food.com', 'www.food.com'].includes(url.hostname) ||
        !url.pathname.replace(/\/$/, '').endsWith(`-${plan.tableId}`) ||
        (snapshot && new URL(snapshot.url).searchParams.get('rid') !== plan.tableId)) {
      throw new Error('Food.com nutrition table does not match the reviewed recipe URL');
    }
  }
  const table = snapshot?.rows?.length ? foodTable(snapshot) : null;
  if (plan.mode === 'page') {
    const cards = pages[plan.source]?.recipes;
    const card = cards?.length === 1 ? cards[0] : null;
    const label = card?.nutrition;
    const clearServing = table || plan.servingGrams || plan.servingDescription || card?.recipeYield || label?.servingSize;
    const conflicts = labelConflict(table, card, plan.source);
    const omissions = omittedWeighedIngredients(table);
    const values = nutrients(label, (row,name) => {
      const cardValue = parseLabelNumber(row?.[PAGE_FIELDS[name]], name);
      const tableValue = table?.serving[name];
      return plan.labelValues?.[name] ?? (tableValue === 0 && cardValue > 0 && cardValue <= 0.5
        ? cardValue : table ? tableValue : cardValue);
    });
    for (const name of plan.unknown) values[name] = null;
    const issue = conflicts.length ? 'publisher nutrition figures disagree'
      : omissions.length ? 'publisher nutrition omits a weighed ingredient'
      : !clearServing ? 'publisher serving size is unclear'
      : !hasCore(values) ? 'publisher nutrition is missing calories or macros' : null;
    if (issue) {
      const fallback = plan.fallback ? resolveEvidence(plan.fallback, pages, tables, profiles, ingredientResult)
        : ingredientResult?.method === 'ingredient_sum' ? ingredientResult : unresolved(plan, []);
      return { ...fallback, source: fallback.source ?? plan.source, label: fallback.label ?? plan.label,
        issues: [issue, ...fallback.issues], publisherConflicts: conflicts, publisherOmissions: omissions };
    }
    return { method: 'source_recipe_nutrition', basis: 'per_serving', servingGrams: plan.servingGrams ?? null,
      values, source: plan.source, tableSource: table ? snapshot.url : null, label: plan.label,
      servingDescription: plan.servingDescription ?? label?.servingSize ?? null,
      assumptions: [plan.note], issues: [] };
  }

  if (plan.mode === 'table' && !table) return unresolved(plan, ['ingredient nutrition table is missing']);
  const components = table ? correctedComponents(table, plan.replace, plan.add, profiles) :
    plan.ingredients.map(ingredient => component(ingredient, profiles));
  const divisor = divisorFor(plan.basis);
  const values = nutrients(components, (rows, name) => {
    if (plan.unknown.includes(name) || rows.some(row => row.values[name] === null)) return null;
    return rows.reduce((sum,row) => sum + row.values[name], 0) / divisor;
  });
  if (!hasCore(values)) return unresolved(plan, ['ingredient evidence lacks calories or macros']);
  if (plan.basis.yieldGrams && (values.kcal > 900 || values.protein_g+values.carbs_g+values.fat_g > 101)) {
    throw new Error('Ingredient estimate exceeds plausible per-100-g values');
  }
  const estimate = plan.estimated ? checkEstimate(plan, components, values.kcal) : null;
  if (estimate?.issue) return { ...unresolved(plan, [estimate.issue]), estimate };
  const modelReview = plan.modelReview;
  const confidence = modelReview ? Math.min(modelReview.estimate, modelReview.verification) : undefined;
  if (modelReview && (!estimate || confidence < MIN_MODEL_CONFIDENCE ||
    !agreesWithCalculation(values, modelReview.proposedValues) || !agreesWithCalculation(values, modelReview.reviewValues))) {
    return unresolved(plan, ['Model estimate no longer meets the confidence and calculation checks']);
  }
  return { method: plan.estimated ? 'standard_recipe_estimate' : 'ingredient_sum',
    basis: plan.basis.servings ? 'per_serving' : 'per_100g', values, servingGrams: null,
    source: plan.source, tableSource: table ? tables[plan.tableId].url : null, label: plan.label,
    assumptions: [plan.note], calculationBasis: plan.basis, components, issues: [],
    ...(plan.measurements && { measurements: plan.measurements }),
    ...(modelReview && { modelReview, confidence }),
    ...(estimate && { estimate }) };
}

export async function loadEvidence(config, ifct) {
  if (!config) return null;
  const [raw, pages, tables, usda] = await Promise.all([
    json(config.plans), json(config.pages), json(config.tables), usdaDataset(config.usda),
  ]);
  const plans = recipeEvidenceSchema.parse(raw);
  const profiles = new Map();
  const byId = new Map(ifct.map(row => [row.id, {
    name: row.name, source: 'https://www.nin.res.in/ebooks/IFCT2017.pdf', values: row.per100g,
  }]));
  for await (const row of usda.foods) {
    byId.set(row.id, { name: row.name, source: fdcSource(row.id), values: nutrients(row, (r,name) => r[name] ?? null) });
  }
  for (const [key, row] of Object.entries(plans.profiles)) {
    const profile = typeof row === 'string' ? byId.get(row) : {
      ...row, values: nutrients(row.values, (r,name) => r[name] ?? null),
    };
    if (!profile) throw new Error(`No complete composition profile for ${key}: ${row}`);
    if (profile.carbBasis === 'available') {
      const { carbs_g, fiber_g } = profile.values;
      profile.availableCarbsPer100g = carbs_g;
      profile.values.carbs_g = carbs_g !== null && fiber_g !== null ? carbs_g + fiber_g : null;
      profile.carbBasis = 'total';
    }
    profiles.set(key, { ...profile, profileId: typeof row === 'string' ? row : null });
  }
  return { recipes: plans.recipes, pages, tables, profiles };
}
