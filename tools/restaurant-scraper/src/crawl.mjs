import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { BrowserEngine, detectChallenge } from './browser.mjs';
import { brandSummary, finishRun, insertSource, openDb, startRun, upsertBrand, upsertItem } from './db.mjs';
import { extractFromJson, extractPage } from './extract.mjs';
import { HttpClient, ProxyPool, sha256 } from './http.mjs';
import { writeExports } from './report.mjs';

export async function loadBrands(path, filter) {
  const data = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  const brands = data.brands ?? data;
  if (!Array.isArray(brands)) throw new Error('brands.seed.json must contain a brands array');
  const wanted = filter && filter !== 'all' ? new Set(filter.split(',').map(value => value.trim()).filter(Boolean)) : null;
  const selected = wanted ? brands.filter(brand => wanted.has(brand.id)) : brands;
  if (wanted) {
    const missing = [...wanted].filter(id => !brands.some(brand => brand.id === id));
    if (missing.length) throw new Error(`Unknown brand ids: ${missing.join(', ')}`);
  }
  return selected;
}

function candidateUrls(url) {
  const urls = [url];
  if (url.includes('magicpin.in')) {
    const delivery = url.replace(/\/menu\/?(\?.*)?$/, '/delivery$1');
    if (delivery !== url) urls.unshift(delivery);
  }
  return urls;
}

function mergeItems(primary, secondary) {
  const seen = new Set();
  const out = [];
  for (const item of [...primary, ...secondary]) {
    const key = `${item.name.toLowerCase()}|${item.nutrition?.kcal ?? ''}|${(item.description ?? '').toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function httpChallenge(response) {
  if (!response) return null;
  if (typeof response.status === 'number' && [403, 429, 503].includes(response.status)) {
    return `http-${response.status}`;
  }
  if (response.body) return detectChallenge(response.status, '', response.body.slice(0, 20000));
  return null;
}

async function readProxyFile(path) {
  if (!path) return [];
  const text = await readFile(resolve(path), 'utf8');
  return text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
}

export async function crawl({
  brandsPath, outDir, brandFilter = 'all', delayMs = 2500, timeoutMs = 30000,
  retries = 2, refresh = false, maxPagesPerBrand = 4,
  respectRobots = true, engine = 'auto', browserName = 'auto', proxy = null,
  proxyFile = null, warmup = false, jitter = true, identify = false,
}) {
  const brands = await loadBrands(brandsPath, brandFilter);
  await mkdir(outDir, { recursive: true });
  const db = openDb(resolve(outDir, 'restaurant-scrape.sqlite'));
  const runId = startRun(db, brandFilter, {
    robotsMode: respectRobots ? 'respect' : 'ignore',
    engine,
  });

  const proxies = [...await readProxyFile(proxyFile), ...(proxy ? [proxy] : [])];
  const proxyPool = new ProxyPool(proxies);
  const client = new HttpClient({
    cacheDir: resolve(outDir, 'cache'), delayMs, timeoutMs, retries, refresh,
    respectRobots, proxyPool, warmup, jitter, identify,
  });
  await client.init();

  let browser = null;
  let activeEngine = engine;
  if (engine !== 'http') {
    browser = new BrowserEngine({
      browserName,
      timeoutMs: Math.max(timeoutMs, 45000),
      proxy: proxies[0] ?? null,
    });
    try {
      await browser.init();
      console.error(`[browser] ${browser.launchedWith} ready`);
    } catch (error) {
      browser = null;
      if (engine === 'browser') throw error;
      activeEngine = 'http';
      console.error(`[browser] unavailable, staying on HTTP: ${error.message}`);
    }
  }

  let sourceCount = 0;
  let itemCount = 0;
  let nutritionCount = 0;

  const loadPage = async url => {
    let httpResponse = null;
    let httpExtraction = null;
    if (activeEngine !== 'browser') {
      try {
        httpResponse = await client.fetch(url, { refresh });
      } catch (error) {
        httpResponse = { url, status: 'error', body: '', headers: {}, fetchedAt: Date.now(), error: error.message };
      }
      if (httpResponse.body && !(typeof httpResponse.status === 'number' && httpResponse.status >= 400)) {
        httpExtraction = extractPage(httpResponse.body, url);
      }
    }
    const challenge = httpChallenge(httpResponse);
    const blockedByRobots = httpResponse?.status === 'blocked';
    const needsBrowser = !blockedByRobots && (activeEngine === 'browser'
      || (activeEngine === 'auto' && browser && (
        !httpResponse?.body
        || (typeof httpResponse.status === 'number' && httpResponse.status >= 400)
        || Boolean(challenge)
        || (httpExtraction?.items.length ?? 0) === 0
      )));
    if (needsBrowser && browser) {
      try {
        const rendered = await browser.fetch(url);
        let browserExtraction = extractPage(rendered.html, rendered.finalUrl || url);
        if (rendered.captures?.length) {
          const fromJson = rendered.captures.flatMap(capture => extractFromJson(capture.data, capture.url));
          const domCount = browserExtraction.items.length;
          browserExtraction = {
            ...browserExtraction,
            items: fromJson.length >= Math.max(5, domCount * 0.4)
              ? fromJson
              : mergeItems(browserExtraction.items, fromJson),
          };
        }
        if (!httpExtraction || browserExtraction.items.length >= httpExtraction.items.length
          || rendered.challenge === null) {
          return {
            response: rendered,
            extraction: browserExtraction,
            engine: 'browser',
            challenge: rendered.challenge,
          };
        }
      } catch (error) {
        console.error(`  [browser-fail] ${url} ${error.message}`);
      }
    }
    return {
      response: httpResponse ?? {
        url, status: 'error', body: '', headers: {}, fetchedAt: Date.now(), error: 'no response',
      },
      extraction: httpExtraction ?? { platform: 'unknown', items: [] },
      engine: 'http',
      challenge,
    };
  };

  try {
    for (const brand of brands) {
      upsertBrand(db, brand);
      const seeds = (brand.seeds ?? []).slice(0, maxPagesPerBrand);
      if (!seeds.length) {
        console.error(`[skip] ${brand.id}: no seed URLs`);
        continue;
      }
      console.error(`[brand] ${brand.name} (${seeds.length} pages)`);
      for (const seed of seeds) {
        const seedUrl = typeof seed === 'string' ? seed : seed.url;
        const city = typeof seed === 'object' ? seed.city ?? null : null;
        const outlet = typeof seed === 'object' ? seed.outlet ?? null : null;
        const candidates = candidateUrls(seedUrl);
        let best = null;
        let lastFailure = null;

        for (const url of candidates) {
          const loaded = await loadPage(url);
          const nutrition = loaded.extraction.items.filter(item => item.has_nutrition).length;
          const score = nutrition * 100 + loaded.extraction.items.length;
          if (!best || score > best.score) best = { url, ...loaded, nutrition, score };
          if (nutrition > 0) break;
          if (!loaded.response.body && !loaded.response.html) lastFailure = { url, ...loaded };
        }

        if (!best || (!best.response.body && !best.response.html)) {
          const failure = lastFailure ?? best;
          insertSource(db, {
            runId, brandId: brand.id, url: failure?.url ?? seedUrl,
            host: new URL(failure?.url ?? seedUrl).host,
            platform: seed.platform ?? null, city, outlet,
            engine: failure?.engine ?? 'http', challenge: failure?.challenge ?? null,
            profile: failure?.response?.profile ?? null,
            response: failure?.response ?? {
              status: 'error', body: '', headers: {}, fetchedAt: Date.now(), error: 'no candidates',
            },
            contentHash: null, itemCount: 0, nutritionCount: 0,
          });
          sourceCount += 1;
          console.error(`  [fail] ${failure?.response?.status ?? 'error'} ${failure?.url ?? seedUrl} ${failure?.response?.error ?? ''}`);
          continue;
        }

        const { url, response, extraction, nutrition, engine: usedEngine, challenge } = best;
        const host = new URL(url).host;
        const sourceId = insertSource(db, {
          runId, brandId: brand.id, url, host, platform: extraction.platform, city, outlet,
          engine: usedEngine, challenge, profile: response.profile ?? null,
          response, contentHash: sha256(response.body ?? response.html ?? ''),
          itemCount: extraction.items.length, nutritionCount: nutrition,
        });
        sourceCount += 1;
        itemCount += extraction.items.length;
        nutritionCount += nutrition;

        for (const item of extraction.items) {
          upsertItem(db, {
            runId, brandId: brand.id, sourceId, sourceUrl: url, platform: extraction.platform,
            city, outlet, item, fetchedAt: response.fetchedAt,
          });
        }
        console.error(`  [ok] ${usedEngine} ${extraction.platform} items=${extraction.items.length} with_nutrition=${nutrition} ${url}`);
      }
    }
  } finally {
    if (browser) await browser.close();
  }

  finishRun(db, runId);
  const summary = brandSummary(db, runId);
  await writeExports({ db, runId, outDir, summary });
  db.close();

  return {
    runId, brands: brands.length, sources: sourceCount, items: itemCount, nutritionItems: nutritionCount,
    cache: client.stats, engine: activeEngine, robots: respectRobots ? 'respect' : 'ignore', outDir,
  };
}
