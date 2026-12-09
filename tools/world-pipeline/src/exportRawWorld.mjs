import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip, createGzip } from 'node:zlib';

const DEFAULT_CORPUS = 'tools/india-pipeline/dist/recipe-db-world/corpus.jsonl.gz';
const DEFAULT_RECOVERY = 'tools/india-pipeline/dist/recipe-db-world/recovery';
const DEFAULT_OUT = 'tools/world-pipeline/dist/world_raw.jsonl.gz';
const DEFAULT_PILOT = 'tools/world-pipeline/dist/pilot_200.jsonl.gz';

// Streaming RFC-4180 CSV parser (handles multiline quoted fields cleanly with O(1) memory)
async function streamCsvRows(filePath, onRow) {
  const stream = createReadStream(filePath, { encoding: 'utf8', highWaterMark: 1 << 20 });
  let headers = null;
  let row = [];
  let field = '';
  let inQuotes = false;
  let pendingQuote = false;

  const finishRow = () => {
    row.push(field);
    field = '';
    if (!headers) {
      headers = row.map((h, idx) => (idx === 0 ? h.replace(/^\uFEFF/, '') : h).trim());
    } else if (row.length > 1 || row[0] !== '') {
      onRow(headers, row);
    }
    row = [];
  };

  for await (const chunk of stream) {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (inQuotes) {
        if (pendingQuote) {
          if (ch === '"') {
            field += '"';
            pendingQuote = false;
          } else {
            inQuotes = false;
            pendingQuote = false;
            if (ch === ',') {
              row.push(field);
              field = '';
            } else if (ch === '\n') {
              finishRow();
            } else if (ch !== '\r') {
              field += ch;
            }
          }
        } else if (ch === '"') {
          pendingQuote = true;
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        if (field.length === 0) {
          inQuotes = true;
        } else {
          field += '"';
        }
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\n') {
        finishRow();
      } else if (ch !== '\r') {
        field += ch;
      }
    }
  }
  if (inQuotes && pendingQuote) inQuotes = false;
  if (field.length > 0 || row.length > 0) finishRow();
}

function parseRVector(str) {
  const s = String(str || '').trim();
  if (!s || s === 'NA' || s === 'character(0)') return [];
  if (!s.startsWith('c(')) {
    return [s.replace(/^"|"$/g, '').trim()].filter(Boolean);
  }
  // Extract double-quoted elements inside c("...", "...")
  const inner = s.slice(2, s.endsWith(')') ? -1 : s.length);
  const out = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inQ) {
      if (ch === '\\' && i + 1 < inner.length) {
        cur += inner[++i];
      } else if (ch === '"' && inner[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQ = false;
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQ = true;
    }
  }
  return out.filter(Boolean);
}

function cleanText(str, maxLen = 0) {
  const s = String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return maxLen > 0 && s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function parseNum(v) {
  if (v == null || v === '' || v === 'NA') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parsePublisherId(url) {
  const s = String(url || '');
  const fc = /(?:geniuskitchen|food)\.com\/recipe\/[^?\s#]*?-(\d+)(?:[/?#]|$)/i.exec(s);
  if (fc) return { source: 'foodcom', id: fc[1] };
  const ar = /allrecipes\.com\/recipe\/(\d+)/i.exec(s);
  if (ar) return { source: 'allrecipes', id: ar[1] };
  return null;
}

function parseServingsFromYield(yieldStr) {
  const s = String(yieldStr || '').trim();
  if (!s) return null;
  const m = /(\d+(?:\.\d+)?)\s*(?:-\s*(\d+(?:\.\d+)?))?\s*(?:servings?|portions?)/i.exec(s);
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  const mid = (a + b) / 2;
  return Number.isFinite(mid) && mid > 0 && mid <= 200 ? mid : null;
}

function computeQualityScore(rec) {
  let score = 0;
  if (rec.effective_servings != null) score += 25;
  if (rec.archive_servings != null && !rec.archive_yield_conflict) score += 20;
  if (rec.archive_yield_conflict) score -= 20;
  if (rec.instructions && rec.instructions.length >= 60) score += 20;
  if (rec.archive_kcal != null && rec.archive_kcal >= 25 && rec.archive_kcal <= 2500) score += 10;
  const rating = rec.rating ?? 0;
  const reviews = rec.reviews ?? 0;
  score += Math.min(25, Math.log1p(reviews) * (rating > 0 ? rating : 3.5));
  const ingCount = (rec.ingredients || []).length;
  if (ingCount >= 3 && ingCount <= 22) score += 10;
  // Penalize blog/personal junk titles
  if (/\b(chef\s*#|oamc|ww\s*\d+|my\s+mom'?s|another\s+|best\s+ever|world'?s\s+best|copycat)\b/i.test(rec.canonical_name)) {
    score -= 15;
  }
  return Math.round(score * 100) / 100;
}

function buildStratifiedPilot(records, targetCount = 200) {
  const chosen = [];
  const seenIds = new Set();
  const add = (r, tag) => {
    if (!r || seenIds.has(r.rep_id)) return false;
    seenIds.add(r.rep_id);
    chosen.push({ ...r, pilot_tag: tag });
    return true;
  };

  // 1. Deliberate adversarial edge-case buckets from Sol's v2 audit (~55 recipes)
  const buckets = [
    { tag: 'edge:tiramisu_ladyfinger', max: 6, test: r => /\btiramisu\b|\bladyfinger/i.test(r.canonical_name) || r.ingredients.some(l => /ladyfinger/i.test(l)) },
    { tag: 'edge:deep_fry', max: 8, test: r => /\bdeep[- ]?fr/i.test(`${r.canonical_name} ${r.instructions || ''}`) && r.ingredients.some(l => /\b(oil|shortening)\b/i.test(l)) },
    { tag: 'edge:marinade_brine', max: 8, test: r => /\b(discard\s+marinade|marinate|brine)\b/i.test(`${r.canonical_name} ${r.instructions || ''}`) },
    { tag: 'edge:dietary_claim', max: 8, test: r => /\b(vegan|vegetarian|eggless|dairy[- ]?free)\b/i.test(r.canonical_name) },
    { tag: 'edge:romaine_leaves', max: 6, test: r => r.ingredients.some(l => /\bleaves?\b/i.test(l) && /\b(lettuce|romaine|cabbage)\b/i.test(l)) },
    { tag: 'edge:cherry_tomato', max: 6, test: r => r.ingredients.some(l => /\b(cherry|grape)\s+tomato/i.test(l)) },
    { tag: 'edge:herb_garlic_powder', max: 6, test: r => r.ingredients.some(l => /\b(garlic|onion)\s+powder\b/i.test(l)) && r.ingredients.some(l => /\b(cilantro|basil|dill|mint|oregano)\b/i.test(l)) },
    { tag: 'edge:asian_veg_wonton', max: 6, test: r => r.ingredients.some(l => /\b(water\s+chestnut|bean\s+sprout|bamboo\s+shoot|wonton\s+wrapper|egg\s+roll\s+wrapper)\b/i.test(l)) },
    { tag: 'edge:pizza', max: 5, test: r => /\bpizza\b/i.test(r.canonical_name) && r.ingredients.some(l => /\b(dough|crust)\b/i.test(l)) },
    { tag: 'edge:confection_low_moisture', max: 5, test: r => /\b(buckeye|truffle|fudge|bark|praline|brittle)\b/i.test(r.canonical_name) },
    { tag: 'edge:coffee_drink', max: 4, test: r => /\b(latte|cappuccino|iced\s+coffee|mocha|espresso)\b/i.test(r.canonical_name) },
    { tag: 'edge:junk_or_conflict', max: 8, test: r => /\b(chef\s*#|oamc|another\s+ramen)\b/i.test(r.canonical_name) || r.archive_yield_conflict },
  ];

  // Deterministic stride through records for reproducible sampling
  for (const b of buckets) {
    let added = 0;
    for (let i = 0; i < records.length && added < b.max; i++) {
      const r = records[i];
      if (r.ingredients.length >= 2 && b.test(r)) {
        if (add(r, b.tag)) added++;
      }
    }
  }

  // 2. Stratified round-robin across ALL cuisines present in the corpus
  const byCuisine = new Map();
  for (const r of records) {
    if (!seenIds.has(r.rep_id) && r.ingredients.length >= 3) {
      if (!byCuisine.has(r.cuisine)) byCuisine.set(r.cuisine, []);
      byCuisine.get(r.cuisine).push(r);
    }
  }
  const allCuisines = [...byCuisine.keys()].sort();
  let round = 0;
  while (chosen.length < targetCount) {
    let anyAdded = false;
    for (const c of allCuisines) {
      if (chosen.length >= targetCount) break;
      const list = byCuisine.get(c);
      if (!list || round >= list.length) continue;
      const stride = Math.max(1, Math.floor(list.length / Math.max(2, Math.ceil(targetCount / allCuisines.length))));
      const idx = (round * stride + Math.floor(round / 2)) % list.length;
      const rec = list[idx];
      if (add(rec, `cuisine:${c}`)) anyAdded = true;
    }
    round++;
    if (!anyAdded || round > 200) break;
  }

  return chosen;
}

async function writeJsonlGz(outPath, rows) {
  await mkdir(dirname(outPath), { recursive: true });
  await new Promise((res, rej) => {
    const gz = createGzip({ level: 6 });
    const out = createWriteStream(outPath);
    gz.pipe(out);
    out.on('finish', res);
    out.on('error', rej);
    gz.on('error', rej);
    for (const r of rows) {
      gz.write(`${JSON.stringify(r)}\n`);
    }
    gz.end();
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      corpus: { type: 'string', default: DEFAULT_CORPUS },
      recovery: { type: 'string', default: DEFAULT_RECOVERY },
      out: { type: 'string', default: DEFAULT_OUT },
      pilot: { type: 'string', default: DEFAULT_PILOT },
      'pilot-count': { type: 'string', default: '200' },
    },
  });

  const corpusPath = resolve(values.corpus);
  const recoveryDir = resolve(values.recovery);
  const outPath = resolve(values.out);
  const pilotPath = resolve(values.pilot);
  const pilotCount = Number(values['pilot-count']) || 200;

  console.log(`Reading corpus: ${corpusPath}`);
  const rawRecipes = [];
  const wantedFoodcom = new Set();
  const wantedAllrecipes = new Set();

  const rl = createInterface({ input: createReadStream(corpusPath).pipe(createGunzip()) });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    const pub = parsePublisherId(rec.publisher);
    if (pub?.source === 'foodcom') wantedFoodcom.add(pub.id);
    else if (pub?.source === 'allrecipes') wantedAllrecipes.add(pub.id);
    rawRecipes.push({ rec, pub });
  }
  console.log(`Loaded ${rawRecipes.length} corpus rows (foodcom wanted: ${wantedFoodcom.size}, allrecipes wanted: ${wantedAllrecipes.size})`);

  // Load Food.com archive enrichment
  const foodcomMap = new Map();
  const fcCsv = resolve(recoveryDir, 'foodcom.csv');
  if (existsSync(fcCsv)) {
    let idx = null;
    await streamCsvRows(fcCsv, (headers, row) => {
      if (!idx) {
        idx = {
          id: headers.indexOf('RecipeId'),
          cat: headers.indexOf('RecipeCategory'),
          kw: headers.indexOf('Keywords'),
          rating: headers.indexOf('AggregatedRating'),
          reviews: headers.indexOf('ReviewCount'),
          kcal: headers.indexOf('Calories'),
          servings: headers.indexOf('RecipeServings'),
          yield: headers.indexOf('RecipeYield'),
          instr: headers.indexOf('RecipeInstructions'),
        };
      }
      const id = row[idx.id];
      if (!wantedFoodcom.has(id)) return;
      const steps = parseRVector(row[idx.instr]);
      const keywords = parseRVector(row[idx.kw]).slice(0, 8);
      const archServ = parseNum(row[idx.servings]) ?? parseServingsFromYield(row[idx.yield]);
      foodcomMap.set(id, {
        archive_source: 'foodcom',
        archive_category: cleanText(row[idx.cat], 80) || null,
        archive_keywords: keywords,
        rating: parseNum(row[idx.rating]),
        reviews: parseNum(row[idx.reviews]) ?? 0,
        archive_kcal: parseNum(row[idx.kcal]),
        archive_servings: archServ,
        archive_yield: cleanText(row[idx.yield], 80) || null,
        instructions: cleanText(steps.join(' '), 0) || null,
      });
    });
    console.log(`Matched ${foodcomMap.size} / ${wantedFoodcom.size} from foodcom.csv`);
  }

  // Fallback from foodcom-live.jsonl
  const fcLive = resolve(recoveryDir, 'foodcom-live.jsonl');
  if (existsSync(fcLive)) {
    let liveMatched = 0;
    const rlLive = createInterface({ input: createReadStream(fcLive) });
    for await (const line of rlLive) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        const id = String(obj.key || '').replace(/^foodcom:/, '');
        if (wantedFoodcom.has(id) && !foodcomMap.has(id)) {
          foodcomMap.set(id, {
            archive_source: 'foodcom_live',
            archive_category: null,
            archive_keywords: [],
            rating: null,
            reviews: 0,
            archive_kcal: parseNum(obj.values?.kcal),
            archive_servings: parseServingsFromYield(obj.yield),
            archive_yield: cleanText(obj.yield, 80) || null,
            instructions: null,
          });
          liveMatched++;
        }
      } catch {}
    }
    console.log(`Matched ${liveMatched} additional from foodcom-live.jsonl`);
  }

  // Load Allrecipes archive enrichment
  const allrecipesMap = new Map();
  const arCsv = resolve(recoveryDir, 'allrecipes.csv');
  if (existsSync(arCsv)) {
    let idx = null;
    await streamCsvRows(arCsv, (headers, row) => {
      if (!idx) {
        idx = {
          url: headers.indexOf('url'),
          cat: headers.indexOf('category'),
          rating: headers.indexOf('rating'),
          reviews: headers.indexOf('review_count'),
          directions: headers.indexOf('directions'),
          servings: headers.indexOf('servings'),
          yield: headers.indexOf('yield'),
          kcal: headers.indexOf('calories'),
        };
      }
      const pub = parsePublisherId(row[idx.url]);
      if (!pub || !wantedAllrecipes.has(pub.id)) return;
      const archServ = parseNum(row[idx.servings]) ?? parseServingsFromYield(row[idx.yield]);
      allrecipesMap.set(pub.id, {
        archive_source: 'allrecipes',
        archive_category: cleanText(row[idx.cat], 80) || null,
        archive_keywords: [],
        rating: parseNum(row[idx.rating]),
        reviews: parseNum(row[idx.reviews]) ?? 0,
        archive_kcal: parseNum(row[idx.kcal]),
        archive_servings: archServ,
        archive_yield: cleanText(row[idx.yield], 80) || null,
        instructions: cleanText(row[idx.directions], 0) || null,
      });
    });
    console.log(`Matched ${allrecipesMap.size} / ${wantedAllrecipes.size} from allrecipes.csv`);
  }

  // Merge and emit enriched raw records
  const enriched = [];
  const stats = {
    total: 0,
    with_instructions: 0,
    with_archive_kcal: 0,
    with_effective_servings: 0,
    missing_servings: 0,
    archive_yield_conflicts: 0,
    cuisines: {},
  };

  for (const { rec, pub } of rawRecipes) {
    const arch = pub?.source === 'foodcom'
      ? foodcomMap.get(pub.id)
      : pub?.source === 'allrecipes'
        ? allrecipesMap.get(pub.id)
        : null;

    const rdbServ = parseNum(rec.servings);
    const archServ = arch?.archive_servings ?? null;
    const conflict = Boolean(
      rdbServ && archServ && (Math.max(rdbServ, archServ) / Math.min(rdbServ, archServ) > 1.25)
    );
    const effectiveServ = rdbServ ?? archServ ?? null;

    const row = {
      rep_id: rec.rep_id,
      canonical_name: cleanText(rec.canonical_name, 160),
      cuisine: rec.cuisine,
      source_region: rec.source_region || null,
      publisher: rec.publisher || null,
      stated_servings: rec.stated_servings ?? null,
      servings: rdbServ,
      archive_servings: archServ,
      archive_yield: arch?.archive_yield ?? null,
      archive_yield_conflict: conflict,
      effective_servings: effectiveServ,
      ingredients: (rec.ingredients || []).map(l => cleanText(l, 220)).filter(Boolean),
      instructions: arch?.instructions ?? null,
      archive_category: arch?.archive_category ?? null,
      archive_keywords: arch?.archive_keywords ?? [],
      archive_kcal: arch?.archive_kcal ?? null,
      rating: arch?.rating ?? null,
      reviews: arch?.reviews ?? 0,
      cooking_method: rec.cooking_method || 'unknown',
    };
    row.quality_score = computeQualityScore(row);

    enriched.push(row);
    stats.total++;
    if (row.instructions) stats.with_instructions++;
    if (row.archive_kcal) stats.with_archive_kcal++;
    if (row.effective_servings) stats.with_effective_servings++;
    else stats.missing_servings++;
    if (row.archive_yield_conflict) stats.archive_yield_conflicts++;
    stats.cuisines[row.cuisine] = (stats.cuisines[row.cuisine] || 0) + 1;
  }

  await writeJsonlGz(outPath, enriched);
  const pilot = buildStratifiedPilot(enriched, pilotCount);
  await writeJsonlGz(pilotPath, pilot);

  const summaryPath = resolve(dirname(outPath), 'world_raw_summary.json');
  const summary = {
    ...stats,
    cuisine_count: Object.keys(stats.cuisines).length,
    pilot_count: pilot.length,
    pilot_tags: pilot.reduce((acc, r) => {
      acc[r.pilot_tag] = (acc[r.pilot_tag] || 0) + 1;
      return acc;
    }, {}),
  };
  await writeFile(summaryPath, JSON.stringify(summary, null, 2));
  console.log('Export complete:', JSON.stringify({
    total: summary.total,
    cuisine_count: summary.cuisine_count,
    with_instructions: summary.with_instructions,
    with_archive_kcal: summary.with_archive_kcal,
    missing_servings: summary.missing_servings,
    archive_yield_conflicts: summary.archive_yield_conflicts,
    pilot_count: summary.pilot_count,
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
