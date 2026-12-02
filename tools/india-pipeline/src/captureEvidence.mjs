import { readFile, rename, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { load } from 'cheerio';
import { readConfig } from './config.mjs';
import { recipeEvidenceSchema } from './recipeEvidence.mjs';

async function readJson(path) {
  try {
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

export function parseRecipeCards(html) {
  const $ = load(html);
  const recipes = [];
  function visit(value) {
    if (typeof value !== 'object' || !value) return;
    const types = [value['@type']].flat();
    if (types.includes('Recipe')) {
      const { name, nutrition, recipeYield, recipeIngredient, recipeInstructions } = value;
      recipes.push({ name, nutrition, recipeYield, ingredients: recipeIngredient, instructions: recipeInstructions });
      return;
    }
    for (const child of Object.values(value)) visit(child);
  }
  $('script[type="application/ld+json"]').each((_, script) => {
    try {
      visit(JSON.parse($(script).text()));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  });
  return recipes;
}

export function parseFoodTable(html) {
  const $ = load(html);
  return $('table').first().find('tr').toArray().map(row =>
    $(row).children().map((_, cell) => $(cell).text().trim().replace(/\s+/g, ' ')).get());
}

async function fetchHtml(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

async function save(path, data) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(data, null, 2) + '\n');
  await rename(temporary, path);
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' } } });
  if (!values.config) throw new Error('Usage: npm run capture -- --config dist/inputs-oracle.json');
  const { config } = await readConfig(values.config);
  if (!config.evidence) throw new Error('Config needs an evidence section');
  const { evidence } = config;
  const plans = recipeEvidenceSchema.parse(await readJson(evidence.plans));
  const pages = await readJson(evidence.pages);
  const tables = await readJson(evidence.tables);
  let captured = 0;
  let failed = 0;
  const reviewedPlans = Object.values(plans.recipes).flatMap(plan => [plan, ...(plan.fallback ? [plan.fallback] : [])]);
  for (const plan of reviewedPlans) {
    try {
      if (plan.tableId && !tables[plan.tableId]?.rows?.length) {
        const url = new URL('https://www.food.com/recipe/nutrition');
        url.searchParams.set('rid', plan.tableId);
        const rows = parseFoodTable(await fetchHtml(url.href));
        if (!rows.length) throw new Error('Missing nutrition table');
        tables[plan.tableId] = { url: url.href, rows };
        captured++;
      }
      if (plan.mode === 'page' && (plan.tableId || !plan.labelValues?.kcal) &&
        !Array.isArray(pages[plan.source]?.recipes)) {
        const recipes = parseRecipeCards(await fetchHtml(plan.source)).filter(card => card.nutrition);
        if (recipes.length !== 1 && !plan.tableId && !plan.labelValues?.kcal) {
          throw new Error('Expected one publisher nutrition card');
        }
        pages[plan.source] = { recipes };
        captured++;
      }
    } catch (error) {
      failed++;
      console.error(`${plan.source}: ${error.message}`);
    }
  }
  if (captured) {
    await save(evidence.pages, pages);
    await save(evidence.tables, tables);
  }
  console.log(JSON.stringify({ captured, failed }));
  if (failed) process.exitCode = 1;
}

if (import.meta.main) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
