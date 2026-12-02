import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { load } from 'cheerio';
import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from 'hyparquet';
import { readCsv, REQUIRED_NUTRIENTS, OPTIONAL_NUTRIENTS } from '../../pack-builder/src/index.ts';

export const NUTRIENTS = [...REQUIRED_NUTRIENTS, ...OPTIONAL_NUTRIENTS];
export const RECIPE_DB = 'https://cosylab.iiitd.edu.in/recipedb/search_recipeInfo/';

export function key(value) {
  return value.normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

export function number(value) {
  if (typeof value === 'string' && !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value.trim())) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function nutrients(values, convert) {
  return Object.fromEntries(NUTRIENTS.map(name => [name, convert(values, name)]));
}

// The nodef transcription expresses composition in grams per 100 g, with energy in kJ.
// Available carbohydrate excludes fibre. Free sugars cannot stand in for total sugars.
const IFCT_FIELDS = {
  kcal: ['enerc', 1 / 4.184], protein_g: ['protcnt', 1], carbs_g: ['choavldf', 1],
  fat_g: ['fatce', 1], fiber_g: ['fibtg', 1], sat_fat_g: ['fasat', 1],
  sodium_mg: ['na', 1000], calcium_mg: ['ca', 1000], iron_mg: ['fe', 1000],
  potassium_mg: ['k', 1000],
};

// Plain paneer (L003) is an unfibred milk product. Other transcription zeroes
// still need a verified source before they can stand in for a measurement.
const IFCT_ZERO_FIBRE = new Set(['L003']);

export async function readIfct(path) {
  const rows = [];
  for await (const row of readCsv(path, ['code', 'name', 'lang', ...Object.values(IFCT_FIELDS).map(([column]) => column)])) {
    if (!row.code.trim() || !row.name.trim()) throw new Error('IFCT row needs both code and name');
    const aliases = row.lang.split(';').map(part => part.trim().replace(/^\p{L}+\.\s*/u, '').replace(/\.$/, ''));
    const code = row.code.trim();
    const per100g = nutrients(row, (values, name) => {
      const field = IFCT_FIELDS[name];
      const value = field && number(values[field[0]]);
      // The transcription collapses some missing values to zero. Preserve that uncertainty.
      return value > 0 ? value * field[1] : null;
    });
    if (per100g.fiber_g === null && number(row.fibtg) === 0 && IFCT_ZERO_FIBRE.has(code)) {
      per100g.fiber_g = 0;
    }
    const availableCarbs = per100g.carbs_g;
    per100g.carbs_g = availableCarbs !== null && per100g.fiber_g !== null
      ? availableCarbs + per100g.fiber_g : null;
    rows.push({
      id: `ifct:${code}`, name: row.name.trim(), aliases: aliases.filter(Boolean),
      per100g, availableCarbsPer100g: availableCarbs,
    });
  }
  if (!rows.length || new Set(rows.map(row => row.id)).size !== rows.length) {
    throw new Error('Expected a nonempty IFCT file with unique food codes');
  }
  return rows;
}

async function* readParquet(path, columns) {
  const file = await asyncBufferFromFile(path);
  const metadata = await parquetMetadataAsync(file);
  const names = new Set(metadata.schema.map(({ name }) => name));
  const missing = columns.filter(column => !names.has(column));
  if (missing.length) throw new Error(`${path}: missing Parquet columns: ${missing.join(', ')}`);
  let rowStart = 0;
  for (const group of metadata.row_groups) {
    const rowEnd = rowStart + Number(group.num_rows);
    yield* await parquetReadObjects({ file, metadata, columns, rowStart, rowEnd });
    rowStart = rowEnd;
  }
}

const INDIC_FIELDS = {
  kcal: 'Nut_Calories', protein_g: 'Nut_Protein', carbs_g: 'Nut_Carbohydrates', fat_g: 'Nut_Fat',
  fiber_g: 'Nut_Fiber', sugar_g: 'Nut_Sugar', sat_fat_g: 'Nut_SaturatedFat', sodium_mg: 'Nut_Sodium',
  calcium_mg: 'Nut_Calcium', iron_mg: 'Nut_Iron', potassium_mg: 'Nut_Potassium',
};

export async function* indicRecipes(recipes, version) {
  const columns = ['recipe_id', 'RecipeName', 'URL', 'SourceSite', 'Servings_num', 'IngredientsList',
    'source_licence', 'source_terms_url', 'is_recipe', 'title_is_placeholder', 'badlist_hard'];
  for await (const row of readParquet(recipes, columns)) {
    if (row.is_recipe !== true || row.title_is_placeholder || row.badlist_hard || !row.RecipeName?.trim()) continue;
    yield {
      id: `indic:${row.recipe_id}`, source: 'indic', sourceId: String(row.recipe_id), version,
      name: row.RecipeName.trim(), url: row.URL, upstream: row.SourceSite,
      sourceLicence: row.source_licence, sourceTerms: row.source_terms_url,
      servings: number(row.Servings_num) || null, ingredientText: row.IngredientsList,
    };
  }
}

export async function readIndicEstimates(path, ids) {
  const estimates = new Map();
  const columns = ['recipe_id', 'Nut_MatchCov', 'Nut_Tier', ...Object.values(INDIC_FIELDS)];
  for await (const row of readParquet(path, columns)) {
    if (!ids.has(String(row.recipe_id))) continue;
    estimates.set(String(row.recipe_id), {
      method: 'IndicRecipeNutri published whole-dish estimate', coverage: row.Nut_MatchCov,
      tier: row.Nut_Tier, totals: nutrients(row, (values, name) => number(values[INDIC_FIELDS[name]])),
    });
  }
  return estimates;
}

export function indicIngredients(serialized) {
  if (!serialized) return [];
  const list = JSON.parse(serialized);
  if (!Array.isArray(list) || list.some(line => typeof line !== 'string')) {
    throw new Error('Expected Indic IngredientsList to contain an array of strings');
  }
  return list.filter(line => line.trim()).map(raw => ({ raw, name: raw, state: '', quantity: '', unit: '' }));
}

export async function* recipeDbIndex(path, version) {
  const rows = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  if (!Array.isArray(rows)) throw new Error('Expected RecipeDB index as a JSON array');
  for (const row of rows) {
    const sourceId = String(row.id);
    if (!/^\d+$/.test(sourceId) || typeof row.title !== 'string' || !row.title.trim()) {
      throw new Error('Expected each RecipeDB index row to have a numeric id and a title');
    }
    yield {
      id: `recipedb:${sourceId}`, source: 'recipedb', sourceId, version, name: row.title.trim(),
      url: RECIPE_DB + sourceId, servings: number(row.servings) || null,
    };
  }
}

export function parseRecipeDbDetails(html) {
  const $ = load(html);
  const table = $('table').filter((_, element) =>
    $(element).find('th').map((_, cell) => $(cell).text().trim()).get().slice(0, 4).join('|') ===
    'Ingredient Name|Quantity|Unit|State',
  ).first();
  if (!table.length) throw new Error('RecipeDB ingredient table is missing');
  const lines = table.find('tr').toArray().flatMap(row => {
    const cells = $(row).children('td').slice(0, 4).map((_, cell) => $(cell).text().replace(/\s+/g, ' ').trim()).get();
    if (cells.length !== 4 || !cells[0]) return [];
    const [name, quantity, unit, state] = cells;
    return [{ raw: [quantity, unit, name, state].filter(Boolean).join(' '), name, state, quantity, unit }];
  });
  const cuisine = $('.title').filter((_, element) => $(element).text().trim() === 'Cuisine')
    .first().next('p').text().trim() || null;
  return { lines, cuisine };
}

export async function recipeDbDetails(recipe, directory, online) {
  const path = join(directory, `${recipe.sourceId}.html`);
  try {
    const html = await readFile(path, 'utf8');
    return { ...parseRecipeDbDetails(html), status: 'cached' };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!online) return { lines: [], status: 'missing' };
  try {
    const response = await fetch(recipe.url, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const html = await response.text();
    const detail = parseRecipeDbDetails(html);
    await writeFile(path, html);
    return { ...detail, status: 'fetched' };
  } catch (error) {
    return { lines: [], status: `unavailable: ${error.message}` };
  }
}
