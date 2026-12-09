import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip, createGzip } from 'node:zlib';
import { z } from 'zod';
import { createOpenCodeAgentServer, DEFAULT_MODEL, extractJsonObject } from './openCodeClient.mjs';

const VALID_CUISINES = new Set([
  'Italian', 'Mexican', 'Canadian', 'French', 'Argentine', 'Indian', 'Chinese', 'US',
  'Australian', 'Greek', 'English', 'Thai', 'German', 'Irish', 'Nigerian',
  'Rest Middle Eastern', 'Rest Caribbean', 'Spanish', 'Japanese', 'Swedish', 'Moroccan',
  'Swiss', 'New Zealander', 'Scottish', 'Russian', 'Polish', 'Dutch', 'Vietnamese',
  'Portuguese', 'Korean', 'Hungarian', 'Filipino', 'Cuban', 'Lebanese', 'Brazilian',
  'Turkish', 'Norwegian', 'Danish', 'Indonesian', 'Pakistani', 'Honduran', 'Belgian',
  'Austrian', 'Egyptian', 'Czech', 'Peruvian', 'Puerto Rican', 'Malaysian', 'Welsh',
  'UK', 'Chilean', 'Colombian', 'Ethiopian', 'Finnish', 'Saudi Arabian', 'Iraqi',
  'Rest Eastern European', 'Nepalese', 'Cambodian', 'Venezuelan', 'Mongolian',
  'Palestinian', 'Laotian', 'Guatemalan', 'Costa Rican', 'Jamaican', 'Libyan',
  'Ecuadorean', 'Israeli', 'Somalian', 'Sudanese', 'Bangladeshi', 'Namibian',
  'Angolan', 'Icelandic',
]);

const SYSTEM_PROMPT = `You are a culinary dataset curator screening recipes before nutrition calculation.

For each recipe return:
- "keep": false ONLY if non-food, personal/unidentifiable junk, garbled/missing core quantities, contradictory to its dietary title, or an ambiguous choose-your-own template. Keep valid recipes even if servings are missing or they use frying baths/marinades/brines.
- "clean_title": concise canonical Title Case dish name (2–70 chars), stripping blog fluff/author IDs while preserving dish identity, key ingredients, and all dietary labels.
- "cuisine": keep input cuisine unless clearly mislabeled (must be a valid cuisine name).
- "reason": short note (<=100 chars).

Return STRICT JSON ONLY:
{"decisions":[{"id":"<exact rep_id>","keep":true,"clean_title":"...","cuisine":"...","reason":"ok"}]}`;

const decisionSchema = z.object({
  id: z.string(),
  keep: z.boolean(),
  clean_title: z.string().trim().min(1).max(120).optional().catch(''),
  cuisine: z.string().trim().optional().catch(''),
  reason: z.string().max(180).optional().catch('').default(''),
});

const batchSchema = z.object({
  decisions: z.array(decisionSchema),
});

async function readJsonlAny(filePath) {
  const rows = [];
  const src = filePath.endsWith('.gz')
    ? createReadStream(filePath).pipe(createGunzip())
    : createReadStream(filePath);
  const rl = createInterface({ input: src, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim()) rows.push(JSON.parse(line));
  }
  return rows;
}

async function writeJsonlGz(filePath, rows) {
  await mkdir(dirname(filePath), { recursive: true });
  await new Promise((res, rej) => {
    const gz = createGzip({ level: 6 });
    const out = createWriteStream(filePath);
    gz.pipe(out);
    out.on('finish', res);
    out.on('error', rej);
    gz.on('error', rej);
    for (const r of rows) gz.write(`${JSON.stringify(r)}\n`);
    gz.end();
  });
}

async function runPool(items, concurrency, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) break;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

async function main() {
  const { values } = parseArgs({
    options: {
      input: { type: 'string', default: 'tools/world-pipeline/dist/pilot_200.jsonl.gz' },
      out: { type: 'string', default: 'tools/world-pipeline/dist/pilot_screened.jsonl.gz' },
      checkpoint: { type: 'string', default: 'tools/world-pipeline/dist/pilot_screen_checkpoint.jsonl' },
      model: { type: 'string', default: DEFAULT_MODEL },
      'batch-size': { type: 'string', default: '20' },
      concurrency: { type: 'string', default: '12' },
      limit: { type: 'string', default: '0' },
    },
  });

  const inputPath = resolve(values.input);
  const outPath = resolve(values.out);
  const ckptPath = resolve(values.checkpoint);
  const batchSize = Number(values['batch-size']) || 20;
  const concurrency = Number(values.concurrency) || 12;
  const limit = Number(values.limit) || 0;

  let rows = await readJsonlAny(inputPath);
  if (limit > 0) rows = rows.slice(0, limit);
  console.log(`Loaded ${rows.length} recipes to screen from ${inputPath}`);

const RATE_LIMIT_RE = /429|rate[_ -]?limit|cooling\s+down|too\s+many\s+requests|quota|overload|capacity|502|503|504|timeout|aborted|transport|ECONN|socket|fetch\s+failed/i;
const sleep = ms => new Promise(r => setTimeout(r, ms));

  const doneMap = new Map();
  if (existsSync(ckptPath)) {
    const rl = createInterface({ input: createReadStream(ckptPath), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        const d = JSON.parse(line);
        if (d.id && !String(d.reason || '').startsWith('screener_fallback')) doneMap.set(d.id, d);
      } catch {}
    }
    console.log(`Resumed ${doneMap.size} screening decisions from checkpoint ${ckptPath}`);
  }
  await mkdir(dirname(ckptPath), { recursive: true });

  const todo = rows.filter(r => !doneMap.has(r.rep_id));
  let failedBatches = 0;
  if (todo.length > 0) {
    const batches = [];
    for (let i = 0; i < todo.length; i += batchSize) {
      batches.push(todo.slice(i, i + batchSize));
    }

    const server = await createOpenCodeAgentServer({
      agentName: 'world-stage1b-screener',
      systemPrompt: SYSTEM_PROMPT,
      model: values.model,
    });

    let completedBatches = 0;
    let pauseUntil = 0;
    const t0 = Date.now();
    try {
      await runPool(batches, concurrency, async (batch) => {
        const payload = batch.map(r => ({
          id: r.rep_id,
          title: r.canonical_name,
          cuisine: r.cuisine,
          servings: r.effective_servings,
          archive_yield: r.archive_yield,
          archive_yield_conflict: r.archive_yield_conflict,
          ingredients: r.ingredients.slice(0, 22),
          instructions_snippet: r.instructions ? r.instructions.slice(0, 260) : null,
        }));
        const prompt = `Screen these ${payload.length} recipes and return ONLY {"decisions":[...]}.\n\n${JSON.stringify(payload)}`;

        let parsed = null;
        let lastErr = null;
        const backoffs = [5000, 15000, 35000, 60000, 90000];
        for (let attempt = 1; attempt <= 6; attempt++) {
          const waitMs = pauseUntil - Date.now();
          if (waitMs > 0) await sleep(waitMs);
          try {
            const raw = await server.askOnce(prompt, 120000);
            const obj = extractJsonObject(raw);
            if (!obj) throw new Error(`No JSON object in response: ${raw.slice(0, 180)}`);
            parsed = batchSchema.parse(obj);
            break;
          } catch (err) {
            lastErr = err;
            const isRate = RATE_LIMIT_RE.test(err.message || '');
            const base = isRate ? (backoffs[Math.min(attempt - 1, backoffs.length - 1)]) : 2000 * attempt;
            if (isRate) pauseUntil = Math.max(pauseUntil, Date.now() + Math.min(30000, base));
            const jitter = Math.floor(Math.random() * 2000);
            console.warn(`[Stage 1B retry ${attempt}/6] ${err.message?.slice(0, 120)} — backing off ${Math.round((base + jitter) / 1000)}s`);
            await sleep(base + jitter);
          }
        }

        if (!parsed) {
          failedBatches++;
          console.error(`[Stage 1B] Batch failed after 6 attempts (NOT checkpointed so resume retries it): ${lastErr?.message?.slice(0, 140)}`);
          return;
        }

        const lines = [];
        const byId = new Map((parsed.decisions || []).map(d => [d.id, d]));
        for (const r of batch) {
          const dec = byId.get(r.rep_id);
          if (!dec) continue; // leave missing items uncheckpointed so resume picks them up cleanly
          const rec = {
            id: r.rep_id,
            keep: dec.keep,
            clean_title: dec.clean_title || r.canonical_name,
            cuisine: VALID_CUISINES.has(dec.cuisine) ? dec.cuisine : r.cuisine,
            reason: dec.reason || (dec.keep ? 'ok' : 'rejected'),
          };
          doneMap.set(r.rep_id, rec);
          lines.push(JSON.stringify(rec));
        }
        if (lines.length) await appendFile(ckptPath, `${lines.join('\n')}\n`);
        completedBatches++;
        if (completedBatches % 20 === 0 || completedBatches === batches.length) {
          const elapsedS = (Date.now() - t0) / 1000;
          const rate = (completedBatches * batchSize) / Math.max(0.1, elapsedS);
          const remaining = Math.max(0, rows.length - doneMap.size);
          const etaMin = (remaining / Math.max(0.1, rate) / 60).toFixed(1);
          console.log(`Screened batch ${completedBatches}/${batches.length} (${doneMap.size}/${rows.length} done, ${rate.toFixed(1)}/s, ETA ${etaMin}m, failed=${failedBatches})`);
        }
      });
    } finally {
      server.close();
    }
  }

  const missingAfter = rows.length - doneMap.size;
  if (missingAfter > 0) {
    console.error(`Stage 1B incomplete: ${missingAfter} recipes remain unscreened (checkpoint saved at ${ckptPath}). Re-run the exact command to resume.`);
    process.exit(2);
  }

  // Merge screening decisions into surviving recipes
  const kept = [];
  const rejected = [];
  let titleCleaned = 0;
  let cuisineFixed = 0;

  for (const r of rows) {
    const dec = doneMap.get(r.rep_id);
    if (!dec || !dec.keep) {
      rejected.push({ rep_id: r.rep_id, title: r.canonical_name, cuisine: r.cuisine, reason: dec?.reason || 'rejected' });
      continue;
    }
    const cleanTitle = (dec.clean_title || r.canonical_name).trim();
    const cleanCuisine = VALID_CUISINES.has(dec.cuisine) ? dec.cuisine : r.cuisine;
    const aliases = Array.isArray(r.aliases) ? [...r.aliases] : [];
    if (cleanTitle.toLowerCase() !== r.canonical_name.toLowerCase()) {
      titleCleaned++;
      if (!aliases.some(a => a.toLowerCase() === r.canonical_name.toLowerCase())) {
        aliases.unshift(r.canonical_name);
      }
    }
    if (cleanCuisine !== r.cuisine) cuisineFixed++;
    kept.push({
      ...r,
      original_title: r.canonical_name,
      canonical_name: cleanTitle,
      original_cuisine: r.cuisine,
      cuisine: cleanCuisine,
      aliases: aliases.slice(0, 8),
      screen_reason: dec.reason,
    });
  }

  await writeJsonlGz(outPath, kept);
  const summaryPath = outPath.replace(/\.jsonl\.gz$/, '_summary.json');
  const summary = {
    input: rows.length,
    kept: kept.length,
    rejected: rejected.length,
    keep_rate_pct: Math.round((kept.length / Math.max(1, rows.length)) * 1000) / 10,
    title_cleaned: titleCleaned,
    cuisine_fixed: cuisineFixed,
    sample_rejections: rejected.slice(0, 20),
  };
  await writeFile(summaryPath, JSON.stringify(summary, null, 2));
  console.log('Stage 1B screening complete:', JSON.stringify({
    input: summary.input,
    kept: summary.kept,
    rejected: summary.rejected,
    keep_rate_pct: summary.keep_rate_pct,
    title_cleaned: summary.title_cleaned,
    cuisine_fixed: summary.cuisine_fixed,
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
