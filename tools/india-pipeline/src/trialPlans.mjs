import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { load } from 'cheerio';
import { usdaDataset } from '../../pack-builder/src/index.ts';
import { readConfig } from './config.mjs';
import { ingredientIndex } from './nutrition.mjs';
import { foodTable, resolveEvidence } from './recipeEvidence.mjs';
import { addBlendReference, applyReviewedMatches, indexReferenceNames, recoverIngredients, recoveryReferences } from './ingredientRecovery.mjs';
import { key, NUTRIENTS, nutrients, readIfct } from './sources.mjs';

const json = async path => JSON.parse(await readFile(path, 'utf8'));
const save = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + '\n');
const titles = name => (/&\w|&#/.test(name) ? load(name, {}, false).text() : name)
  .split('|').map(value => key(value).replace(/^(?:how to make|recipe for) | (?:recipe|rezept)$/g, '')).filter(Boolean);

export function sameTitle(left, right) {
  const source = new Set(titles(left));
  return titles(right).some(name => source.has(name));
}

export function servingsFor(yieldText) {
  for (const value of [yieldText].flat()) {
    if (!['string', 'number'].includes(typeof value)) continue;
    const text = String(value).trim();
    const match = text.match(/^(\d+(?:\.\d+)?)$/) ??
      text.match(/(?:^|,\s*)(\d+(?:\.\d+)?)\s*(?:servings?|serving\(s\)|portions?|people|persons?)\.?$/i);
    if (match && Number(match[1]) > 0) return Number(match[1]);
  }
  return null;
}

function servingDescription(card) {
  const size = card.nutrition?.servingSize;
  if (typeof size === 'string' && /^per\s+(?:\d+\s*(?:g|ml)|(?:recipe|batch))/i.test(size.trim())) return null;
  if (typeof size === 'string' && size.trim()) return `Publisher declares ${size.trim()} per serving.`;
  const count = servingsFor(card.recipeYield);
  if (count) return `One of ${count} publisher-declared servings.`;
  const range = [card.recipeYield].flat().find(value => typeof value === 'string' &&
    /^\d+\s*[-–]\s*\d+\s+(?:servings?|serving\(s\)|portions?|people)$/i.test(value.trim()));
  return range ? `Nutrition for one serving of a recipe yielding ${range.trim()}.` : null;
}

export function plausibleMacros(values) {
  const { kcal, protein_g, carbs_g, fat_g, fiber_g, sugar_g, sat_fat_g } = values;
  if (kcal < 1 || carbs_g + 1 < (fiber_g ?? 0) || carbs_g + 1 < (sugar_g ?? 0) ||
    fat_g + 1 < (sat_fat_g ?? 0)) return false;
  const gross = 4 * (protein_g + carbs_g) + 9 * fat_g;
  const lowest = gross - 4 * (fiber_g ?? 0);
  const tolerance = Math.max(20, kcal * 0.18);
  return kcal >= lowest - tolerance && kcal <= gross + tolerance;
}

const MATERIAL_INGREDIENT = /\b(?:oils?|butter|ghee|cream|milk|yogurt|flour|cheese|paneer|sugar|nuts?|rice|lentils?|dal|beans?|chickpeas?|meat|chicken|fish|tofu|coconut)\b/i;
const CANNED_PULSES = /\bcans?\b.*\b(?:chickpeas?|garbanzo|beans?|lentils?)\b/i;

export function publisherIssue(values, ingredients, table) {
  if (table?.columns.some(({ label, values }) => (values.kcal === null || values.kcal === 0) &&
    /^\d/.test(label) && !/\b(?:to taste|optional|as needed)\b/i.test(label) && MATERIAL_INGREDIENT.test(label))) {
    return 'Publisher table omits a main ingredient or cooking fat';
  }
  if (!plausibleMacros(values)) return 'Publisher calories and macros are inconsistent';
  if (values.kcal > 1200) return 'Publisher serving is unusually high in calories';
  if (values.protein_g < 4 && values.carbs_g < 22 && ingredients.some(line => CANNED_PULSES.test(line))) {
    return 'Publisher macros are low for the listed canned pulses';
  }
  return null;
}

const SALT_WITHOUT_AMOUNT = /^(?:(?:table|sea|kosher|rock|pink) )?salt(?: and (?:(?:black|white|ground) )?pepper)?(?: (?:to taste|as needed|as required))?$|\bsalt\b.*\b(?:to taste|as needed|as required)\b/i;

function capturePath(root, filename) {
  return join(root, 'sources', filename);
}

async function recipeDbMethods(variants, pages, directory) {
  for (const variant of variants) {
    const cards = pages[variant.publisher]?.recipes;
    if (variant.source !== 'recipedb' || !cards?.length || cards.every(card => card.instructions)) continue;
    const match = cards.filter(card => typeof card.name === 'string' && sameTitle(card.name, variant.name));
    if (match.length !== 1 || match[0].instructions) continue;
    try {
      const html = await readFile(join(directory, variant.sourceId + '.html'), 'utf8');
      const steps = load(html)('#steps').text().replace(/\s+/g, ' ').trim();
      if (steps) match[0].instructions = steps;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

function prepareAutomatic(variant, pages, tables, ifctIndex, profiles) {
  if (!variant.publisher) return { issue: 'No publisher URL recovered' };
  const page = pages[variant.publisher];
  if (!page?.recipes) return { issue: `Publisher unavailable (${page?.status ?? page?.error ?? 'unknown'})` };
  const matches = page.recipes.filter(c => typeof c.name === 'string' && sameTitle(c.name, variant.name));
  if (matches.length !== 1) return { issue: page.recipes.length
    ? 'Publisher recipe title could not be matched uniquely' : 'No structured publisher recipe' };
  const card = matches[0];
  const source = page.final ?? variant.publisher;
  const url = new URL(source);
  const isFoodCom = url.hostname === 'www.food.com';
  const tableId = isFoodCom ? /-(\d+)\/?$/.exec(url.pathname)?.[1] : undefined;
  const lines = Array.isArray(card.ingredients) ? card.ingredients : [];
  const description = servingDescription(card);
  let issue = !description ? 'Publisher nutrition lacks a clear serving' : 'Publisher does not publish nutrition';
  const evidence = { [source]: { recipes: [card] } };
  let ingredientTable = null;
  if (tableId && tables[tableId]?.rows?.length) {
    try {
      ingredientTable = { ...foodTable(tables[tableId]), id: tableId, url: tables[tableId].url };
    } catch {
      // A changed table can still use independent ingredient evidence.
    }
  }
  if (description && (card.nutrition || tableId)) {
    const plan = { mode: 'page', source, servingDescription: description,
      unknown: lines.some(line => SALT_WITHOUT_AMOUNT.test(key(String(line)))) ? ['sodium_mg'] : [],
      note: 'Automatically checked the matching publisher recipe, serving basis, and calories against macros.' };
    if (tableId && tables[tableId]?.rows?.length) plan.tableId = tableId;
    if (isFoodCom && (!plan.tableId || !card.nutrition)) {
      issue = 'Food.com recipe card or detailed nutrition table unavailable';
    } else {
      try {
        const result = resolveEvidence(plan, evidence, tables, profiles);
        issue = result.method === 'unresolved' ? result.issues[0]
          : publisherIssue(result.values, lines, ingredientTable);
        if (!issue) return { plan, evidence, result };
      } catch (error) {
        issue = error.message;
      }
    }
  }
  const { plan, blockers } = recoverIngredients(card, source, variant.name, ifctIndex, profiles, ingredientTable);
  if (!plan) return { issue, card, source, ingredientBlockers: blockers };
  let result;
  try {
    result = resolveEvidence(plan, evidence, tables, profiles);
  } catch (error) {
    return { issue, card, source, ingredientBlockers: [{ issue: error.message }] };
  }
  if (result.values && plausibleMacros(result.values) && result.values.kcal <= 1200) {
    return { plan, evidence, result, fallbackReason: issue };
  }
  return { issue, card, source, ingredientBlockers: [{ issue: result.issues[0] ?? 'Calculated serving needs review' }] };
}

const completeness = result => NUTRIENTS.filter(name => result.values[name] !== null).length;
const quality = result => (({ source_recipe_nutrition: 100, ingredient_sum: 50 })[result.method] ?? 0) +
  completeness(result) + (result.tableSource ? 1 : 0);

export async function loadRecoveryData(config) {
  const ifct = await readIfct(config.ifct.csv);
  const index = ingredientIndex(ifct);
  const profiles = new Map(ifct.map(row => [row.id, { name: row.name,
    source: 'https://www.nin.res.in/ebooks/IFCT2017.pdf', values: row.per100g }]));
  for await (const row of usdaDataset(config.evidence.usda).foods) {
    profiles.set(row.id, { name: row.name, source: `https://fdc.nal.usda.gov/food-details/${row.id.slice(4)}/nutrients`,
      values: nutrients(row, (r, name) => r[name] ?? null), units: row.units });
  }
  for (const [id, profile] of recoveryReferences) profiles.set(id, profile);
  addBlendReference(profiles);
  indexReferenceNames(profiles);
  return { index, profiles };
}

async function main() {
  const [baseConfig, rootArg, recipeCache, refreshedPages, destination, reviewedMatches] = process.argv.slice(2);
  if (!baseConfig || !rootArg || !recipeCache) {
    throw new Error('Usage: node src/trialPlans.mjs <base config> <trial directory> <RecipeDB snapshot directory> [refreshed pages JSON] [output directory] [reviewed matches JSON]');
  }
  const root = resolve(rootArg);
  const output = destination ? resolve(destination) : root;
  const { config } = await readConfig(baseConfig);
  const [variants, pages, tables, { index, profiles }] = await Promise.all([
    json(capturePath(root, 'variants.json')), json(capturePath(root, 'pages.json')),
    json(capturePath(root, 'tables.json')), loadRecoveryData(config),
  ]);
  if (reviewedMatches) applyReviewedMatches(profiles, await json(reviewedMatches));
  if (refreshedPages) Object.assign(pages, await json(refreshedPages));
  await recipeDbMethods(variants, pages, recipeCache);

  const screening = [];
  const best = new Map();
  for (const variant of variants) {
    const candidate = prepareAutomatic(variant, pages, tables, index, profiles);
    screening.push({ ...variant, ...(!candidate.result && { issue: candidate.issue }), evidenceUrl: candidate.plan?.source ?? candidate.source,
      method: candidate.result?.method, fallbackReason: candidate.fallbackReason,
      values: candidate.result?.values, ingredientBlockers: candidate.ingredientBlockers });
    if (!candidate.result) continue;
    const previous = best.get(variant.dishId);
    if (!previous || quality(candidate.result) > quality(previous.result)) {
      best.set(variant.dishId, { ...candidate, id: variant.id });
    }
  }

  const selected = [...best.values()];
  const selectedProfiles = new Set(selected.flatMap(c => c.plan.ingredients?.map(([id]) => id) ?? []));
  const plans = {
    profiles: Object.fromEntries([...selectedProfiles].map(id => {
      const reference = recoveryReferences.get(id) ?? (id.startsWith('table:') ? profiles.get(id) : null);
      if (!reference) return [id, id];
      const { units, ...composition } = reference;
      return [id, composition];
    })),
    recipes: Object.fromEntries(selected.map(c => [c.id, c.plan])),
  };
  const selectedPages = Object.assign({}, ...selected.map(c => c.evidence));
  await mkdir(output, { recursive: true });
  config.recipeDb.details = resolve(recipeCache);
  config.pack.version = 'trial-1000-automatic';
  config.evidence = { ...config.evidence, plans: join(output, 'plans.json'), pages: join(output, 'selected-pages.json'),
    tables: capturePath(root, 'tables.json') };
  await Promise.all([
    save(config.evidence.plans, plans), save(config.evidence.pages, selectedPages),
    save(join(output, 'inputs.json'), config), save(join(output, 'screening.json'), screening),
  ]);
  console.log(JSON.stringify({ sampled: new Set(variants.map(v => v.dishId)).size,
    automaticCandidates: selected.length, ingredientCalculations: selected.filter(c => c.plan.mode === 'ingredients').length }));
}

if (import.meta.main) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
