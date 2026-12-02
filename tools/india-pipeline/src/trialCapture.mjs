import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { load } from 'cheerio';
import { parseFoodTable, parseRecipeCards } from './captureEvidence.mjs';
import { parseRecipeDbDetails } from './sources.mjs';

function publicUrl(value, base) {
  try {
    const url = new URL(value, base);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      !url.hostname.includes('.') || isIP(url.hostname) ||
      /\.(?:dataset|internal|local|localhost|test)$/.test(url.hostname)) return null;
    if (url.hostname === 'food.com' || /(^|\.)geniuskitchen\.com$/.test(url.hostname)) url.hostname = 'www.food.com';
    if (url.hostname === 'allrecipes.com') url.hostname = 'www.allrecipes.com';
    if (url.hostname === 'cookpad.com' && url.pathname.startsWith('/in/recipes/')) {
      url.pathname = url.pathname.replace(/^\/in\//, '/eng/');
    }
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

async function fetchPage(start, blockedHosts) {
  let url = start;
  for (let redirects = 0; url && redirects <= 5; redirects++) {
    const { hostname } = new URL(url);
    if (blockedHosts.has(hostname)) return { status: 429, final: url, error: 'host paused after rate limit' };
    try {
      const response = await fetch(url, {
        redirect: 'manual', signal: AbortSignal.timeout(10000),
        headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
          accept: 'text/html,application/xhtml+xml' },
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        url = location && publicUrl(location, url);
        continue;
      }
      const result = { status: response.status, final: url };
      if (response.status === 429) blockedHosts.add(hostname);
      if (!response.ok || !/(?:text\/html|application\/xhtml\+xml)/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel();
        return result;
      }
      return { ...result, html: await response.text() };
    } catch (error) {
      return { final: url, error: error.cause?.code ?? error.name };
    }
  }
  return { final: url, error: 'redirect unavailable' };
}

async function readOptional(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function save(path, value) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value) + '\n');
  await rename(temporary, path);
}

async function parallel(items, workers, phase, operation) {
  let cursor = 0;
  let completed = 0;
  const start = performance.now();
  await Promise.all(Array.from({ length: workers }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await operation(items[index]);
      completed++;
      if (completed % 50 === 0 || completed === items.length) console.log(`${phase} ${completed}/${items.length}`);
    }
  }));
  return { attempted: completed, seconds: (performance.now() - start) / 1000 };
}

function readVariants(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(`
      SELECT id, dish_id AS dishId, source, source_id AS sourceId, name, source_url AS url,
             json_extract(payload, '$.servings') AS servings
      FROM recipe_variants ORDER BY id
    `).all();
  } finally {
    db.close();
  }
}

const recipePageId = url => url && new URL(url).hostname === 'www.food.com'
  ? /\/recipe\/(?:[^/]+-)?(\d+)\/?(?:\?|$)/.exec(url)?.[1] ?? null : null;

async function main() {
  const [inventory, output, recipeCache] = process.argv.slice(2);
  if (inventory === '--refresh-cards') {
    const [sourceDirectory, targetFile, destination] = process.argv.slice(3);
    if (!destination) throw new Error('Provide source directory, target dish IDs and destination JSON');
    const [variants, pages, targets] = await Promise.all([
      readFile(join(sourceDirectory, 'variants.json'), 'utf8'),
      readFile(join(sourceDirectory, 'pages.json'), 'utf8'), readFile(targetFile, 'utf8'),
    ]).then(values => values.map(value => JSON.parse(value)));
    const wanted = new Set(targets);
    const pending = [...new Set(variants.filter(v => wanted.has(v.dishId) && pages[v.publisher]?.recipes?.length)
      .map(v => v.publisher))];
    const blocked = new Set();
    const updated = {};
    const refresh = async url => {
      const { html, ...details } = await fetchPage(url, blocked);
      if (!html) return;
      const recipes = parseRecipeCards(html);
      if (recipes.some(card => card.instructions)) updated[url] = { ...details, recipes };
    };
    await Promise.all([
      parallel(pending.filter(recipePageId), 4, 'Food.com recipe methods', refresh),
      parallel(pending.filter(url => !recipePageId(url)), 6, 'Other recipe methods', refresh),
    ]);
    await save(destination, updated);
    console.log(JSON.stringify({ requested: pending.length, refreshed: Object.keys(updated).length }));
    return;
  }
  if (!inventory || !output || !recipeCache) {
    throw new Error('Usage: node src/trialCapture.mjs <inventory.sqlite> <output directory> <RecipeDB snapshot directory>');
  }
  const variants = readVariants(inventory);
  const pageCache = join(output, 'page-cache');
  await Promise.all([mkdir(pageCache, { recursive: true }), mkdir(recipeCache, { recursive: true })]);
  const blockedHosts = new Set();
  const pages = {};
  const tables = {};
  const recipeDb = {};
  const started = performance.now();
  const timings = {};

  async function snapshot(url, parse) {
    const stamp = createHash('sha256').update(url).digest('hex');
    const path = join(pageCache, stamp + '.json');
    const cached = await readOptional(path);
    if (cached) return JSON.parse(cached);
    const { html, ...record } = await fetchPage(url, blockedHosts);
    const result = { ...record, ...(html && parse(html)) };
    await save(path, result);
    return result;
  }
  const capturePage = async url => {
    pages[url] = await snapshot(url, html => ({ recipes: parseRecipeCards(html) }));
  };
  const known = new Set();
  for (const variant of variants) {
    if (variant.source !== 'indic') continue;
    variant.publisher = variant.url && publicUrl(variant.url);
    if (variant.publisher && !/\/recipe\/\d+\/?$/.test(new URL(variant.publisher).pathname)) known.add(variant.publisher);
  }

  const [detailsTime, knownTime] = await Promise.all([
    parallel(variants.filter(variant => variant.source === 'recipedb'), 4, 'RecipeDB details', async variant => {
      const path = join(recipeCache, variant.sourceId + '.html');
      const cached = await readOptional(path);
      const response = cached ? { status: 'cached', html: cached } : await fetchPage(variant.url, blockedHosts);
      const { html, ...details } = response;
      recipeDb[variant.id] = details;
      if (!html) return;
      try {
        const parsed = parseRecipeDbDetails(html);
        details.cuisine = parsed.cuisine;
        if (!cached) await writeFile(path, html);
        const $ = load(html);
        const source = $('.title').filter((_, element) => $(element).text().trim() === 'Source')
          .first().next('p').find('a').first().attr('href');
        variant.publisher = source && publicUrl(source);
      } catch (error) {
        details.error = error.message;
      }
    }),
    parallel([...known], 8, 'Indic publisher pages', capturePage),
  ]);
  timings.recipeDb = detailsTime;
  timings.indicPublishers = knownTime;

  const fullFoodUrls = new Map();
  for (const { publisher } of variants) {
    const id = recipePageId(publisher);
    if (id && new URL(publisher).pathname.replace(/\/$/, '').endsWith('-' + id)) fullFoodUrls.set(id, publisher);
  }
  for (const variant of variants) {
    const id = recipePageId(variant.publisher);
    if (id) variant.publisher = fullFoodUrls.get(id) ?? variant.publisher;
  }
  const pending = [...new Set(variants.map(variant => variant.publisher).filter(url => url && !Object.hasOwn(pages, url)))];
  const foodPending = pending.filter(recipePageId);
  const otherPending = pending.filter(url => !recipePageId(url));
  const [foodTime, otherTime] = await Promise.all([
    parallel(foodPending, 4, 'Food.com publisher pages', capturePage),
    parallel(otherPending, 8, 'Other publisher pages', capturePage),
  ]);
  timings.foodPublishers = foodTime;
  timings.otherPublishers = otherTime;

  const foodIds = [...new Set(Object.entries(pages).flatMap(([url, record]) =>
    record.recipes?.length ? [recipePageId(record.final ?? url)].filter(Boolean) : []))];
  timings.foodTables = await parallel(foodIds, 4, 'Food.com nutrition tables', async id => {
    const url = `https://www.food.com/recipe/nutrition?rid=${id}`;
    tables[id] = { url, ...await snapshot(url, html => ({ rows: parseFoodTable(html) })) };
  });
  await Promise.all([
    save(join(output, 'variants.json'), variants), save(join(output, 'pages.json'), pages),
    save(join(output, 'tables.json'), tables), save(join(output, 'recipedb-status.json'), recipeDb),
    save(join(output, 'capture-timing.json'), { ...timings, totalSeconds: (performance.now() - started) / 1000 }),
  ]);
}

if (import.meta.main) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
