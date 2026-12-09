import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { load } from 'cheerio';
import { buildPack, validatePack } from '../../pack-builder/src/index.ts';
import { calculateDishNutrition, loadDictionaryMap } from './calculateAllNutrition.mjs';
import { readConfig } from './config.mjs';
import { loadCompleteProfiles } from './ingredientParserV2.mjs';

const BASE = 'https://cosylab.iiitd.edu.in/recipedb/';
const CUISINES = [
  { country: 'US', name: 'American', field: 'region', value: 'US', staples: ['meatloaf', 'cheeseburger', 'clam chowder', 'buffalo wings', 'cornbread', 'jambalaya'] },
  { country: 'FR', name: 'French', field: 'subregion', value: 'French', staples: ['croissant', 'ratatouille', 'quiche lorraine', 'coq au vin', 'bouillabaisse', 'tartiflette'] },
  { country: 'JP', name: 'Japanese', field: 'subregion', value: 'Japanese', staples: ['miso soup', 'ramen', 'onigiri', 'okonomiyaki', 'oyakodon', 'tonkatsu'] },
  { country: 'TH', name: 'Thai', field: 'subregion', value: 'Thai', staples: ['pad thai', 'tom yum', 'green curry', 'som tam', 'mango sticky rice', 'pad kra pao'] },
  { country: 'VN', name: 'Vietnamese', field: 'subregion', value: 'Vietnamese', staples: ['pho', 'banh mi', 'bun bo hue', 'bun cha', 'goi cuon', 'banh xeo'] },
  { country: 'CN', name: 'Chinese', field: 'subregion', value: 'Chinese', staples: ['mapo tofu', 'kung pao chicken', 'char siu', 'dan dan noodles', 'congee', 'xiao long bao'] },
];

const titleKey = text => text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const PREPARATION_ONLY = /^(?:skinless|boneless|fresh|frozen|cooked|uncooked|dried?|chopped|sliced|ground|minced|large|small|medium|whole)$/;

const stapleMatch = (title, staple) => ` ${titleKey(title)} `.includes(` ${titleKey(staple)} `);

export function parseListing(html, cuisine, pageNumber) {
  const $ = load(html);
  const activeButton = $('#bold_button').text().trim();
  const actualPage = Number($('.pagination li').filter((_, li) => $(li).attr('id') === activeButton).text());
  if (actualPage && actualPage !== pageNumber) throw new Error(`Expected page ${pageNumber}, received ${actualPage}`);
  const pageCount = Math.max(1, ...$('.pagination li a').map((_, a) => Number($(a).text()) || 0).get());
  const recipes = [];
  let unreadable = 0;
  let otherCuisine = 0;
  let rows = 0;

  for (const row of $('tbody tr').toArray()) {
    const cells = $(row).children('td');
    const link = cells.eq(0).find('a[href*="/search_recipeInfo/"]');
    const id = /\/search_recipeInfo\/(\d+)$/.exec(link.attr('href') ?? '')?.[1];
    if (!id) continue;
    rows++;
    const cuisineCell = cuisine.field === 'region' ? 1 : 2;
    if (cells.eq(cuisineCell).text().trim() !== cuisine.value) {
      otherCuisine++;
      continue;
    }
    const payload = /^handleInfoClick\((.*)\)$/s.exec(cells.find('button[onclick^="handleInfoClick"]').attr('onclick') ?? '')?.[1];
    let data;
    try { data = JSON.parse(payload); } catch { unreadable++; continue; }
    const title = cells.eq(0).text().replace(/\s+/g, ' ').trim();
    if (String(data?.Recipe_id) !== id || !title || !Array.isArray(data.Ingredients)) {
      unreadable++;
      continue;
    }
    const statedServings = cells.eq(3).text().trim();
    const servingMatch = /^(?:serves\s+)?(\d+)(?:\s+(?:servings?|people|persons?))?$/i.exec(statedServings);
    const ingredients = data.Ingredients.map(ingredient => {
      const phrase = ingredient.ingredient_Phrase?.trim();
      return phrase || [ingredient.quantity, ingredient.unit, ingredient.ingredient_name, ingredient.state].filter(Boolean).join(' ');
    }).filter(Boolean);
    recipes.push({ id, title, servings: servingMatch ? Number(servingMatch[1]) : null, ingredients,
      publisher: data.url || null, url: new URL(`search_recipeInfo/${id}`, BASE).href });
  }
  return { rows, pageCount, unreadable, otherCuisine, recipes };
}

async function readListing(cuisine, pageNumber, query, cache, offline) {
  const key = query ? `staple-${titleKey(query).replaceAll(' ', '-')}` : `page-${pageNumber}`;
  const cachePath = join(cache, `${cuisine.country}-${key}.json`);
  try { return JSON.parse(await readFile(cachePath, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT' || offline) throw error;
  }

  const path = `search_${cuisine.field}/${encodeURIComponent(cuisine.value)}`;
  const options = pageNumber === 1 && !query ? {} : {
    method: 'POST', body: new URLSearchParams({ autocomplete_cuisine: cuisine.value, autocomplete_recipe: query, page: String(pageNumber) }),
  };
  const url = new URL(options.method ? 'search_recipe' : path, BASE);
  await delay(1250);
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`RecipeDB HTTP ${response.status} for ${cuisine.name}, ${query || `page ${pageNumber}`}`);
  const listing = parseListing(await response.text(), cuisine, pageNumber);
  if (!query && !listing.rows) throw new Error(`RecipeDB returned no rows for ${cuisine.name}, page ${pageNumber}`);
  await writeFile(cachePath, JSON.stringify(listing), { flag: 'wx' });
  return listing;
}

async function buildCuisine(cuisine, context, dictionary, out, cache, options) {
  const first = await readListing(cuisine, 1, '', cache, options.offline);
  const pageCount = first.pageCount;
  const samplePages = options['all-pages'] || cuisine.country === options['full-country']
    ? Array.from({ length: pageCount }, (_, i) => i + 1)
    : [1, Math.min(2, pageCount), Math.ceil(pageCount / 2), pageCount];
  const pages = [...new Set(samplePages)].filter(page => page >= 1);
  const records = new Map();
  let sourceRows = 0;
  let unreadableRows = 0;
  let mismatchedRows = 0;
  let lastPageRows = null;

  for (const page of pages) {
    const listing = page === 1 ? first : await readListing(cuisine, page, '', cache, options.offline);
    if (page === pageCount) lastPageRows = listing.rows;
    sourceRows += listing.rows;
    unreadableRows += listing.unreadable;
    mismatchedRows += listing.otherCuisine;
    for (const recipe of listing.recipes) records.set(recipe.id, recipe);
  }

  const candidates = new Map(records);
  for (const staple of cuisine.staples) {
    const listing = await readListing(cuisine, 1, staple, cache, options.offline);
    for (const recipe of listing.recipes.filter(recipe => stapleMatch(recipe.title, staple))) {
      candidates.set(recipe.id, recipe);
    }
  }

  const audited = [...candidates.values()].map(recipe => ({ ...recipe,
    nutrition: calculateDishNutrition(recipe, context, dictionary),
  }));
  const byId = new Map(audited.map(row => [row.id, row]));
  const accepted = new Map();
  for (const row of audited.filter(row => row.nutrition.passed_clean && row.nutrition.serving_g > 0)
    .sort((a, b) => b.nutrition.quality_score - a.nutrition.quality_score || Number(a.id) - Number(b.id))) {
    const name = titleKey(row.title);
    if (name && !accepted.has(name)) accepted.set(name, row);
  }
  const foods = [...accepted.values()].map(row => ({
    id: `recipedb:${row.id}`, name: row.title, category: `${cuisine.name} dish`, prep_state: 'prepared', basis: 'per_serving',
    serving_g: row.nutrition.serving_g, ...row.nutrition.per_serving, quality_score: row.nutrition.quality_score,
    units: [{ label: '1 serving', grams: row.nutrition.serving_g }],
  }));
  const packId = `recipedb-${cuisine.country.toLowerCase()}-research`;
  const packPath = join(out, `${packId}.octpack.sqlite`);
  if (foods.length) {
    await buildPack({ meta: {
      pack_id: packId, name: `${cuisine.name} recipes (research pilot)`, version: '1', kind: 'regional', region: cuisine.country,
      license: 'CC BY-NC-SA 3.0 (RecipeDB). Local research pilot. Nutrient composition references include USDA SR Legacy and IFCT 2017.',
      attribution_text: `Recipes from RecipeDB (Batra et al., IIIT-Delhi). Nutrition and estimated serving weights calculated using USDA SR Legacy and IFCT 2017 reference profiles.${dictionary ? ' Model-assisted ingredient matching.' : ''} Individual rows have not been manually reviewed.`,
      attribution_url: BASE,
    }, foods, warnings: [] }, packPath, { overwrite: true });
    const verification = await validatePack(packPath);
    if (!verification.valid) throw new Error(`Invalid ${cuisine.name} pilot pack: ${verification.errors.join(', ')}`);
  }
  await writeFile(join(out, `${packId}-audit.json`), JSON.stringify(audited));
  const report = {
    cuisine: cuisine.name, listingUrl: new URL(`search_${cuisine.field}/${encodeURIComponent(cuisine.value)}`, BASE).href,
    pageCount, pagesScanned: pages.length, sourceRows, lastPageRows, unreadableRows, mismatchedRows,
    sampledRecipes: records.size, samplePassed: [...records.keys()].filter(id => byId.get(id).nutrition.passed_clean).length,
    candidates: audited.length, packRows: foods.length, packFile: foods.length ? `${packId}.octpack.sqlite` : null,
    staples: cuisine.staples.map(staple => ({ staple,
      titleMatches: audited.filter(row => stapleMatch(row.title, staple)).length,
      packed: [...accepted.values()].filter(row => stapleMatch(row.title, staple)).length,
    })),
  };
  console.log(JSON.stringify(report));
  const mappingRows = audited.map(row => JSON.stringify({ canonical_name: row.title, ingredients: row.ingredients }));
  return { report, mappingRows };
}

async function main() {
  const { values } = parseArgs({ options: {
    config: { type: 'string', default: 'tools/india-pipeline/dist/original100-fallback/inputs.json' },
    out: { type: 'string', default: 'tools/india-pipeline/dist/recipe-db-cuisines' },
    dict: { type: 'string' },
    offline: { type: 'boolean', default: false },
    'all-pages': { type: 'boolean', default: false },
    'full-country': { type: 'string' },
  } });
  if (values['full-country'] && !CUISINES.some(cuisine => cuisine.country === values['full-country'])) {
    throw new Error('Expected --full-country to be one of US, FR, JP, TH, VN, CN');
  }
  const out = resolve(values.out);
  const cache = join(out, 'source');
  await mkdir(cache, { recursive: true });
  const { config } = await readConfig(resolve(values.config));
  const context = await loadCompleteProfiles(config);
  const dictionary = values.dict ? new Map([...await loadDictionaryMap(resolve(values.dict))].filter(([name, match]) =>
    match.confidence >= 0.85 && context.profiles.has(match.profile_id) && !PREPARATION_ONLY.test(name),
  )) : null;
  if (dictionary && !dictionary.size) throw new Error('Ingredient dictionary has no usable mappings');
  const summary = [];
  const mappingInput = [];
  for (const cuisine of CUISINES) {
    const { report, mappingRows } = await buildCuisine(cuisine, context, dictionary, out, cache, values);
    summary.push(report);
    mappingInput.push(...mappingRows);
    await writeFile(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
  }
  await writeFile(join(out, 'mapping-input.jsonl.gz'), gzipSync(`${mappingInput.join('\n')}\n`));
}

if (import.meta.main) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
