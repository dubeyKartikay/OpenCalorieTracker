import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip, createGzip } from 'node:zlib';
import { z } from 'zod';
import { loadReferenceDb } from './referenceDb.mjs';
import { calculateAndVerifyRow, ALLOWED_CATEGORIES, ALLOWED_METHODS, ALLOWED_ROLES } from './nutritionEngine.mjs';
import { createOpenCodeAgentServer, DEFAULT_MODEL, DEFAULT_EFFORT, extractJsonObject } from './openCodeClient.mjs';
import { buildIngredientCacheFromCheckpoint, renderSlimCandidate } from './ingredientCache.mjs';

const DEFAULT_USDA = 'tools/india-pipeline/dist/sources/sr-legacy/FoodData_Central_sr_legacy_food_csv_2018-04';
const DEFAULT_IFCT = 'tools/india-pipeline/dist/sources/ifct.csv';

const CORE_RULES = `NECESSARY CONDITIONS:
- category: ${ALLOWED_CATEGORIES.join(', ')}
- cooking_method: ${ALLOWED_METHODS.join(', ')}
- role: ${ALLOWED_ROLES.join(', ')}
- Account for every source_index (0..N-1) with verbatim raw text. Use ONLY real fdc:/ifct: IDs shown in candidates or search results (prefer ifct: for South Asian foods).
- Stay faithful to the source: preserve stated servings (when servings is null or a bulk container/weight yield, infer realistic single-person servings — never set servings=1 for a multi-serving batch; pick between conflicting archive servings if flagged). If ingredients contradict a dietary label in the title, reject (never swap ingredients to hide a contradiction).
- Match exact food, preparation state, and total recipe edible grams (use official USDA portion weights; account for inedible waste/bones and rendered-off cooking fat when mapping to edible-only profiles). Match bare ingredients to bare/plain profiles — never a finished composite/topped dish.
- Roles: use deep_fry_bath / shallow_fry_oil (oil profile_id, grams=0) ONLY for true frying baths (greasing, brushing, or sauté oil stays consumed); marinade_discarded (full marinade grams) for discarded marinades; brine_discarded (profile_id=null) for discarded brines; water_or_ice (profile_id=null, water grams); garnish_optional only for unmeasured/optional items; duplicate_line only for true duplicates. Set unmeasured_salt=true when salt is unmeasured.`;

const SYSTEM_PROMPT = `You are a culinary nutritionist mapping a recipe into a structured ingredient spec for our deterministic USDA SR Legacy / IFCT 2017 nutrition calculator. Never compute calories or macros yourself.

ACTIONS (return STRICT JSON ONLY, no markdown or prose):
1. {"action":"search","queries":["..."]} — search USDA/IFCT when pre-fetched candidates lack an exact match (up to 6 queries).
2. {"action":"inspect_source"} — read the complete untruncated raw recipe and instructions whenever truncated or unclear.
3. {"action":"submit","spec":{"servings":4,"category":"main_dish","cooking_method":"simmered_stew","unmeasured_salt":false,"ingredients":[{"source_index":0,"raw":"<verbatim source line>","role":"consumed","profile_id":"fdc:...","grams":100,"portion_note":""}],"notes":""}}
4. {"action":"confirm"} — commit your verified spec after reviewing the calculated breakdown (when prompted to review).
5. {"action":"reject","reason":"short factual reason"} — reject if the source recipe is genuinely broken, contradictory, or unquantifiable.

${CORE_RULES}
- VERIFY BEFORE SUBMITTING: double-check every food match, gram conversion, edible yield, and role against the full instructions (call inspect_source or search if unsure). If verification fails, fix the errors or reject.`;

const BATCH_SYSTEM_PROMPT = `You are a culinary nutritionist mapping a batch of recipes in ONE turn into structured ingredient specs for our deterministic USDA SR Legacy / IFCT 2017 nutrition calculator. Never compute calories or macros yourself.

For EACH recipe in the batch, choose one action:
- "submit": when ALL ingredients have accurate matches in the provided candidates and the recipe is clear.
- "escalate": when ANY ingredient needs a database search (missing exact candidate), instructions are truncated and needed, or you are unsure — escalated recipes go to our multi-turn search/inspect agent automatically. NEVER guess a wrong profile_id; escalate instead!
- "reject": if the source recipe is genuinely broken, contradicts its dietary label, or is unquantifiable.

${CORE_RULES}

Return STRICT JSON ONLY (no markdown, no prose; keep portion_note <= 30 chars and notes short):
{"results":[{"id":"<rep_id>","action":"submit","spec":{"servings":4,"category":"main_dish","cooking_method":"simmered_stew","unmeasured_salt":false,"ingredients":[{"source_index":0,"raw":"<verbatim>","role":"consumed","profile_id":"fdc:...","grams":100,"portion_note":"1 cup"}],"notes":""}},{"id":"<rep_id>","action":"escalate","reason":"needs search"},{"id":"<rep_id>","action":"reject","reason":"..."}]}`;

const actionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('search'),
    queries: z.array(z.string().trim().min(1).max(80)).min(1).max(8),
  }),
  z.object({
    action: z.literal('inspect_source'),
  }),
  z.object({
    action: z.literal('submit'),
    spec: z.record(z.string(), z.any()),
  }),
  z.object({
    action: z.literal('confirm'),
  }),
  z.object({
    action: z.literal('reject'),
    reason: z.string().trim().min(1).transform(s => s.slice(0, 300)),
  }),
]);

const batchItemSchema = z.discriminatedUnion('action', [
  z.object({
    id: z.string(),
    action: z.literal('submit'),
    spec: z.record(z.string(), z.any()),
  }),
  z.object({
    id: z.string(),
    action: z.literal('escalate'),
    reason: z.string().optional().default('').transform(s => s.slice(0, 160)),
  }),
  z.object({
    id: z.string(),
    action: z.literal('reject'),
    reason: z.string().trim().min(1).transform(s => s.slice(0, 300)),
  }),
]);

const batchResponseSchema = z.object({
  results: z.array(batchItemSchema),
});

function formatRecipeBlock(recipe, cache, { instrLimit = 900, maxCandidates = 3 } = {}) {
  const isSouthAsian = /^(?:indian|pakistani|nepalese|bangladeshi|sri lankan|india)$/i.test(recipe.cuisine || '');
  const linesBlock = (recipe.ingredients || []).map((raw, idx) => {
    const { lines } = cache.formatCandidatesForLine(raw, recipe.canonical_name, { preferIfct: isSouthAsian, maxCandidates });
    const candText = lines.length
      ? lines.map(l => `  - ${l}`).join('\n')
      : '  - (no match)';
    return `[${idx}] ${raw}\n${candText}`;
  }).join('\n');

  const fullInstr = recipe.instructions ? String(recipe.instructions) : null;
  const instrTruncated = Boolean(fullInstr && fullInstr.length > instrLimit);
  const meta = {
    id: recipe.rep_id,
    title: recipe.canonical_name,
    cuisine: recipe.cuisine,
    servings: recipe.servings,
    stated_servings: recipe.stated_servings,
    archive_servings: recipe.archive_servings,
    archive_yield: recipe.archive_yield,
    archive_yield_conflict: recipe.archive_yield_conflict || undefined,
    instructions: fullInstr ? (instrTruncated ? `${fullInstr.slice(0, instrLimit)}… [TRUNCATED]` : fullInstr) : null,
    instructions_truncated: instrTruncated || undefined,
  };
  return `RECIPE ${JSON.stringify(meta)}\nINGREDIENTS:\n${linesBlock}`;
}

function buildInitialPrompt(recipe, cache) {
  return `Convert this recipe into a verified nutrition spec. Return STRICT JSON ONLY (action: "search", "inspect_source", "submit", or "reject").

${formatRecipeBlock(recipe, cache, { instrLimit: 1500, maxCandidates: 4 })}`;
}

function buildBatchPrompt(recipes, cache) {
  const blocks = recipes.map((r, i) => `=== RECIPE ${i + 1}/${recipes.length} ===\n${formatRecipeBlock(r, cache, { instrLimit: 750, maxCandidates: 4 })}`);
  return `Map these ${recipes.length} recipes. Return STRICT JSON ONLY: {"results":[...]} with one entry per recipe id (action: "submit", "escalate", or "reject").

${blocks.join('\n\n')}`;
}

const RATE_LIMIT_RE = /429|rate[_ -]?limit|cooling\s+down|too\s+many\s+requests|quota|overload|capacity|502|503|504|timeout|aborted|transport|ECONN|socket|fetch\s+failed/i;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function withBackoff(label, id, brake, fn, maxAttempts = 5) {
  const backoffs = [5000, 15000, 35000, 60000, 90000];
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (brake.circuitOpen) throw new Error('circuit_open');
    const waitMs = brake.pauseUntil - Date.now();
    if (waitMs > 0) await sleep(Math.min(waitMs, 30000));
    if (brake.circuitOpen) throw new Error('circuit_open');
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const isTransient = RATE_LIMIT_RE.test(err.message || '');
      if (!isTransient && attempt >= 2) throw err;
      brake.retries++;
      const base = backoffs[Math.min(attempt - 1, backoffs.length - 1)];
      if (isTransient) brake.pauseUntil = Math.max(brake.pauseUntil, Date.now() + Math.min(30000, base));
      const jitter = Math.floor(Math.random() * 2500);
      if (attempt >= 2) {
        console.warn(`[Stage 2 ${label} retry ${attempt}/${maxAttempts}] ${id}: ${err.message?.slice(0, 100)} — waiting ${Math.round((base + jitter) / 1000)}s`);
      }
      await sleep(base + jitter);
    }
  }
  throw lastErr;
}

function finalizeVerifiedRow(recipe, ver, specNotes, { turns, searches, inspectedSource, reviewShown, fastPath, elapsedMs }) {
  return {
    rep_id: recipe.rep_id,
    status: 'verified',
    canonical_name: recipe.canonical_name,
    original_title: recipe.original_title || recipe.canonical_name,
    cuisine: recipe.cuisine,
    aliases: recipe.aliases || [],
    publisher: recipe.publisher || null,
    archive_kcal: recipe.archive_kcal ?? null,
    archive_servings: recipe.archive_servings ?? null,
    rating: recipe.rating ?? null,
    reviews: recipe.reviews ?? 0,
    turns,
    searches,
    inspected_source: inspectedSource,
    reviewed_before_commit: reviewShown,
    fast_path: fastPath,
    elapsed_ms: elapsedMs,
    assumptions: ver.assumptions,
    warnings: ver.warnings,
    notes: specNotes || '',
    ...ver.result,
  };
}

function needsArchiveSanityReview(recipe, ver) {
  const ps = ver.result.per_serving;
  const archKcal = recipe.archive_kcal;
  const archServ = recipe.archive_servings;
  const hasRetention = (ver.assumptions || []).some(a => /deep-frying|marinade|shallow/i.test(a));
  const comparableArchive = Number.isFinite(archKcal) && archKcal >= 30 && Number.isFinite(archServ) && Math.abs(archServ - ver.result.servings) <= 0.5;
  const ratio = comparableArchive ? Math.max(ps.kcal / archKcal, archKcal / Math.max(1, ps.kcal)) : 1;
  return comparableArchive && ratio > 1.75 && !(hasRetention && archKcal > ps.kcal);
}

async function processRecipeSingle(recipe, refDb, cache, server, maxTurns = 7, brake) {
  const isSouthAsian = /^(?:indian|pakistani|nepalese|bangladeshi|sri lankan|india)$/i.test(recipe.cuisine || '');
  let sess;
  try {
    sess = await withBackoff('session', recipe.rep_id, brake, () => server.startSession(150000, 'world-stage2-nutrition-agent'));
  } catch (err) {
    return {
      rep_id: recipe.rep_id,
      status: 'transient_error',
      reason: `llm_error_session: ${err.message}`,
      turns: 0,
      searches: 0,
      elapsed_ms: 0,
    };
  }
  const t0 = Date.now();
  let nextPrompt = buildInitialPrompt(recipe, cache);
  let lastErrors = [];
  let searchesUsed = 0;
  let inspectedSource = false;
  let reviewShown = false;
  let pendingVerified = null;

  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      let rawResp;
      try {
        rawResp = await withBackoff(`turn${turn}`, recipe.rep_id, brake, () => sess.ask(nextPrompt, 150000));
      } catch (err) {
        return {
          rep_id: recipe.rep_id,
          status: 'transient_error',
          reason: `llm_error_turn_${turn}: ${err.message}`,
          turns: turn,
          searches: searchesUsed,
          inspected_source: inspectedSource,
          elapsed_ms: Date.now() - t0,
        };
      }

      const obj = extractJsonObject(rawResp);
      const parsedAction = obj ? actionSchema.safeParse(obj) : null;
      if (!parsedAction || !parsedAction.success) {
        lastErrors = [`invalid_action_json_turn_${turn}: ${parsedAction ? parsedAction.error.message : rawResp.slice(0, 160)}`];
        nextPrompt = `Invalid JSON response. Return STRICT JSON ONLY matching one of:
{"action":"search","queries":[...]}
{"action":"inspect_source"}
{"action":"submit","spec":{...}}
{"action":"confirm"}
{"action":"reject","reason":"..."}`;
        continue;
      }

      const act = parsedAction.data;
      if (act.action === 'reject') {
        return {
          rep_id: recipe.rep_id,
          status: 'rejected',
          reason: act.reason,
          turns: turn,
          searches: searchesUsed,
          inspected_source: inspectedSource,
          fast_path: false,
          elapsed_ms: Date.now() - t0,
        };
      }

      if (act.action === 'confirm') {
        if (pendingVerified) {
          return finalizeVerifiedRow(recipe, pendingVerified.ver, pendingVerified.notes, {
            turns: turn, searches: searchesUsed, inspectedSource, reviewShown, fastPath: false, elapsedMs: Date.now() - t0,
          });
        }
        nextPrompt = 'Nothing to confirm yet — call "submit" first with your complete spec.';
        continue;
      }

      if (act.action === 'inspect_source') {
        inspectedSource = true;
        const fullSource = {
          rep_id: recipe.rep_id,
          original_title: recipe.original_title || recipe.canonical_name,
          canonical_name: recipe.canonical_name,
          cuisine: recipe.cuisine,
          source_region: recipe.source_region || null,
          publisher: recipe.publisher || null,
          stated_servings: recipe.stated_servings ?? null,
          servings: recipe.servings ?? null,
          archive_servings: recipe.archive_servings ?? null,
          archive_yield: recipe.archive_yield ?? null,
          archive_yield_conflict: Boolean(recipe.archive_yield_conflict),
          archive_category: recipe.archive_category ?? null,
          archive_keywords: recipe.archive_keywords ?? [],
          cooking_method: recipe.cooking_method ?? null,
          ingredients_verbatim: (recipe.ingredients || []).map((line, i) => `[${i}] ${line}`),
          full_instructions: recipe.instructions || '(no instructions available in archive)',
        };
        nextPrompt = `FULL RAW SOURCE RECORD:\n${JSON.stringify(fullSource, null, 2)}\n\nNow return STRICT JSON with action "search", "submit", or "reject".`;
        continue;
      }

      if (act.action === 'search') {
        searchesUsed += act.queries.length;
        const blocks = act.queries.map(q => {
          const hits = refDb.searchFoods(q, 8, { preferIfct: isSouthAsian });
          const fmt = hits.length
            ? hits.map(h => `  - ${renderSlimCandidate(h)}`).join('\n')
            : '  - (no results — try simpler/broader USDA wording)';
          return `QUERY "${q}":\n${fmt}`;
        });
        nextPrompt = `SEARCH RESULTS:\n${blocks.join('\n\n')}\n\nNow return STRICT JSON with action "submit" (or another "search" if still missing a food, or "reject").`;
        continue;
      }

      if (act.action === 'submit') {
        const ver = calculateAndVerifyRow(recipe, act.spec, refDb);
        if (ver.verified) {
          if (!reviewShown && turn < maxTurns && needsArchiveSanityReview(recipe, ver)) {
            reviewShown = true;
            pendingVerified = { ver, notes: act.spec.notes || '' };
            const ps = ver.result.per_serving;
            const top5 = [...(ver.result.components || [])]
              .map(c => {
                const p = refDb.getFood(c.profile_id);
                const kcalServ = p ? ((p.values.kcal * c.grams) / 100) / ver.result.servings : 0;
                return { ...c, kcalServ };
              })
              .sort((a, b) => b.kcalServ - a.kcalServ)
              .slice(0, 5)
              .map(c => `- [${c.role}] ${c.source_raw} -> ${c.profile_id} (${c.profile_name}), ${c.grams} g total = ${c.kcalServ.toFixed(0)} kcal/serv`)
              .join('\n');
            nextPrompt = `REVIEW BEFORE COMMITTING (non-blocking sanity check):
Your spec passed math/physics and calculates: ${ps.kcal} kcal/serving (${ver.result.serving_g} g | P=${ps.protein_g}g, C=${ps.carbs_g}g, F=${ps.fat_g}g, Na=${ps.sodium_mg ?? 'null'}mg) across ${ver.result.servings} servings.
Top calorie contributors:
${top5}

Double-check edible yields (bones, rendered cooking fat, drained liquids), raw vs cooked profile choice, unit weights, and roles against the full recipe (call "inspect_source" or "search" if unsure).
Return {"action":"confirm"} to commit as-is, {"action":"submit","spec":{...}} with revisions, or {"action":"reject","reason":"..."}. STRICT JSON ONLY.`;
            continue;
          }
          return finalizeVerifiedRow(recipe, ver, act.spec.notes || '', {
            turns: turn, searches: searchesUsed, inspectedSource, reviewShown, fastPath: false, elapsedMs: Date.now() - t0,
          });
        }

        lastErrors = ver.errors;
        if (turn === maxTurns) break;

        const diag = ver.result
          ? `Computed so far: kcal=${ver.result.per_serving?.kcal}, serving_g=${ver.result.serving_g}g`
          : 'Spec failed pre-calculation validation.';
        nextPrompt = `VERIFICATION FAILED (turn ${turn}/${maxTurns}). ${diag}
ERRORS TO FIX:
${ver.errors.map((e, i) => `${i + 1}. ${e}`).join('\n')}

Fix ALL errors above (call "search" if you need exact USDA/IFCT IDs, call "inspect_source" to check full raw instructions/yield, then "submit" your corrected complete spec; or call "reject" if the source recipe is genuinely broken). Return STRICT JSON ONLY.`;
      }
    }

    if (pendingVerified) {
      return finalizeVerifiedRow(recipe, pendingVerified.ver, pendingVerified.notes, {
        turns: maxTurns, searches: searchesUsed, inspectedSource, reviewShown, fastPath: false, elapsedMs: Date.now() - t0,
      });
    }

    return {
      rep_id: recipe.rep_id,
      status: 'unverified_dropped',
      reason: lastErrors.join(' | ').slice(0, 400) || 'max_turns_exceeded',
      turns: maxTurns,
      searches: searchesUsed,
      inspected_source: inspectedSource,
      fast_path: false,
      elapsed_ms: Date.now() - t0,
    };
  } finally {
    await sess.close();
  }
}

/**
 * Pass 1 Batched Fast-Path: processes N recipes in 1 single turn, committing verified/rejected
 * dishes immediately and returning any escalated/unverified dishes for inline Pass 2 fallback.
 */
async function processBatchFastPath(batch, refDb, cache, server, brake) {
  const t0 = Date.now();
  const prompt = buildBatchPrompt(batch, cache);
  const batchLabel = `batch(${batch[0].rep_id}..${batch.length})`;
  let rawResp;
  try {
    rawResp = await withBackoff('batch', batchLabel, brake, () =>
      server.askOnce(prompt, 210000, 'world-stage2-batch-agent'),
    );
  } catch (err) {
    // If rate-limit/transport failed, mark all as transient_error so circuit breaker trips cleanly
    if (RATE_LIMIT_RE.test(err.message || '') || err.message === 'circuit_open') {
      return {
        done: batch.map(r => ({
          rep_id: r.rep_id,
          status: 'transient_error',
          reason: `llm_error_batch: ${err.message}`,
          turns: 0,
          searches: 0,
          elapsed_ms: Date.now() - t0,
        })),
        escalated: [],
      };
    }
    // Non-transient parse/format failure -> cleanly escalate entire batch to single-recipe Pass 2
    return { done: [], escalated: batch };
  }

  const obj = extractJsonObject(rawResp);
  const parsed = obj ? batchResponseSchema.safeParse(obj) : null;
  if (!parsed || !parsed.success) {
    return { done: [], escalated: batch };
  }

  const elapsedPerDish = Math.round((Date.now() - t0) / Math.max(1, batch.length));
  const byId = new Map(parsed.data.results.map(x => [x.id, x]));
  const done = [];
  const escalated = [];

  for (const recipe of batch) {
    const item = byId.get(recipe.rep_id);
    if (!item || item.action === 'escalate') {
      escalated.push(recipe);
      continue;
    }
    if (item.action === 'reject') {
      done.push({
        rep_id: recipe.rep_id,
        status: 'rejected',
        reason: item.reason,
        turns: 1,
        searches: 0,
        inspected_source: false,
        fast_path: true,
        elapsed_ms: elapsedPerDish,
      });
      continue;
    }
    // action === 'submit'
    const ver = calculateAndVerifyRow(recipe, item.spec, refDb);
    if (ver.verified && !needsArchiveSanityReview(recipe, ver)) {
      done.push(finalizeVerifiedRow(recipe, ver, item.spec.notes || '', {
        turns: 1, searches: 0, inspectedSource: false, reviewShown: false, fastPath: true, elapsedMs: elapsedPerDish,
      }));
    } else {
      // Failed verification OR large archive discrepancy -> escalate to full multi-turn Pass 2!
      escalated.push(recipe);
    }
  }

  return { done, escalated };
}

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
      input: { type: 'string', default: 'tools/world-pipeline/dist/pilot_screened.jsonl.gz' },
      out: { type: 'string', default: 'tools/world-pipeline/dist/pilot_verified.jsonl.gz' },
      checkpoint: { type: 'string', default: 'tools/world-pipeline/dist/pilot_agent_checkpoint.jsonl' },
      'cache-from': { type: 'string', default: '' },
      usda: { type: 'string', default: DEFAULT_USDA },
      ifct: { type: 'string', default: DEFAULT_IFCT },
      model: { type: 'string', default: DEFAULT_MODEL },
      effort: { type: 'string', default: DEFAULT_EFFORT },
      concurrency: { type: 'string', default: '12' },
      'batch-size': { type: 'string', default: '3' },
      'max-turns': { type: 'string', default: '7' },
      limit: { type: 'string', default: '0' },
    },
  });

  const inputPath = resolve(values.input);
  const outPath = resolve(values.out);
  const ckptPath = resolve(values.checkpoint);
  const cachePath = values['cache-from'] ? resolve(values['cache-from']) : ckptPath;
  const concurrency = Number(values.concurrency) || 12;
  const batchSize = Math.max(1, Number(values['batch-size']) || 4);
  const maxTurns = Number(values['max-turns']) || 7;
  const limit = Number(values.limit) || 0;

  console.log('Loading USDA SR Legacy + IFCT 2017 FTS5 reference database...');
  const refDb = await loadReferenceDb({ usdaDir: resolve(values.usda), ifctCsv: resolve(values.ifct) });
  console.log(`Loaded ${refDb.profiles.size} reference foods.`);

  console.log(`Building learned ingredient cache from ${cachePath}...`);
  const cache = await buildIngredientCacheFromCheckpoint(cachePath, refDb);
  console.log(
    `Ingredient cache ready: ${cache.stats.exactLineCount.toLocaleString()} exact consensus lines + ${cache.stats.queryPriorCount.toLocaleString()} query priors (from ${cache.stats.verifiedRowsRead.toLocaleString()} verified dishes).`,
  );

  let recipes = await readJsonlAny(inputPath);
  if (limit > 0) recipes = recipes.slice(0, limit);
  console.log(`Loaded ${recipes.length} screened recipes from ${inputPath}`);

  const doneMap = new Map();
  if (existsSync(ckptPath)) {
    const rl = createInterface({ input: createReadStream(ckptPath), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec.rep_id && rec.status !== 'transient_error' && !String(rec.reason || '').startsWith('llm_error_')) {
          doneMap.set(rec.rep_id, rec);
        }
      } catch {}
    }
    console.log(`Resumed ${doneMap.size} processed recipes from checkpoint ${ckptPath}`);
  }
  await mkdir(dirname(ckptPath), { recursive: true });

  const todo = recipes.filter(r => !doneMap.has(r.rep_id));
  let transientCount = 0;
  let circuitTripped = false;

  if (todo.length > 0) {
    const reasoningEffort = values.effort || undefined;
    console.log(`Starting OpenCode server with model=${values.model} reasoning_effort=${reasoningEffort || 'default'}`);
    const server = await createOpenCodeAgentServer({
      agentName: 'world-stage2-nutrition-agent',
      systemPrompt: SYSTEM_PROMPT,
      extraAgents: { 'world-stage2-batch-agent': BATCH_SYSTEM_PROMPT },
      model: values.model,
      reasoningEffort,
    });

    let completed = 0;
    let verifiedCount = 0;
    let rejectedCount = 0;
    let droppedCount = 0;
    let fastPathCount = 0;
    let escalatedCount = 0;
    let consecutiveTransient = 0;
    const brake = { pauseUntil: 0, retries: 0, circuitOpen: false };
    const t0 = Date.now();
    const logEvery = todo.length >= 200 ? 40 : 8;

    const recordResult = async (res) => {
      if (res.status === 'transient_error') {
        transientCount++;
        consecutiveTransient++;
        if (!brake.circuitOpen) {
          console.error(`[Stage 2 transient skip] ${res.rep_id}: ${res.reason?.slice(0, 140)}`);
        }
        if (consecutiveTransient >= 25 && !brake.circuitOpen) {
          brake.circuitOpen = true;
          circuitTripped = true;
          console.error(`[Stage 2 circuit breaker] ${consecutiveTransient} consecutive transient/rate-limit failures — stopping cleanly so supervisor can cool down and resume from checkpoint.`);
        }
        return;
      }
      consecutiveTransient = 0;
      doneMap.set(res.rep_id, res);
      await appendFile(ckptPath, `${JSON.stringify(res)}\n`);

      completed++;
      if (res.fast_path) fastPathCount++;
      if (res.status === 'verified') verifiedCount++;
      else if (res.status === 'rejected') rejectedCount++;
      else droppedCount++;

      if (completed % logEvery === 0 || completed + transientCount >= todo.length) {
        const elapsedS = (Date.now() - t0) / 1000;
        const rate = completed / Math.max(0.1, elapsedS);
        const remaining = Math.max(0, todo.length - completed);
        const etaH = (remaining / Math.max(0.01, rate) / 3600).toFixed(2);
        const fpPct = Math.round((fastPathCount / Math.max(1, completed)) * 100);
        console.log(
          `Stage 2 progress: ${doneMap.size}/${recipes.length} (+${completed}/${todo.length} this run, ${rate.toFixed(2)}/s, ETA ${etaH}h) | verified=${verifiedCount} rejected=${rejectedCount} dropped=${droppedCount} fast=${fpPct}% esc=${escalatedCount} transient=${transientCount} retries=${brake.retries}`,
        );
      }
    };

    try {
      if (batchSize > 1) {
        // Route giant recipes (>14 ingredients) directly to single-recipe mode so batches never truncate output JSON
        const batchable = [];
        const singles = [];
        for (const r of todo) {
          if ((r.ingredients || []).length > 14) singles.push(r);
          else batchable.push(r);
        }
        const workUnits = [];
        for (let i = 0; i < batchable.length; i += batchSize) {
          workUnits.push({ kind: 'batch', items: batchable.slice(i, i + batchSize) });
        }
        for (const r of singles) {
          workUnits.push({ kind: 'single', item: r });
        }
        console.log(`Starting Pass 1 batched fast-path (${batchable.length} batched in groups of ${batchSize} + ${singles.length} large single recipes, concurrency=${concurrency}) with inline Pass 2 escalation...`);
        await runPool(workUnits, concurrency, async (unit) => {
          if (brake.circuitOpen) return;
          if (unit.kind === 'single') {
            const res = await processRecipeSingle(unit.item, refDb, cache, server, maxTurns, brake);
            await recordResult(res);
            return;
          }
          const { done, escalated } = await processBatchFastPath(unit.items, refDb, cache, server, brake);
          for (const res of done) await recordResult(res);
          for (const escRecipe of escalated) {
            if (brake.circuitOpen) break;
            escalatedCount++;
            const res = await processRecipeSingle(escRecipe, refDb, cache, server, maxTurns, brake);
            await recordResult(res);
          }
        });
      } else {
        await runPool(todo, concurrency, async (recipe) => {
          if (brake.circuitOpen) return;
          const res = await processRecipeSingle(recipe, refDb, cache, server, maxTurns, brake);
          await recordResult(res);
        });
      }
    } finally {
      server.close();
      refDb.close();
    }
  } else {
    refDb.close();
  }

  if (transientCount > 0) {
    console.error(`Stage 2 incomplete: ${transientCount} recipes hit transient errors (NOT checkpointed, circuitTripped=${circuitTripped}). Re-run to resume seamlessly from ${ckptPath}.`);
    process.exit(circuitTripped ? 2 : 3);
  }

  const verifiedRows = [];
  const rejectedRows = [];
  const droppedRows = [];
  let totalTurns = 0;
  let totalSearches = 0;
  let totalFastPath = 0;
  let archRatios = [];

  for (const r of recipes) {
    const res = doneMap.get(r.rep_id);
    if (!res) continue;
    totalTurns += res.turns || 0;
    totalSearches += res.searches || 0;
    if (res.fast_path) totalFastPath++;
    if (res.status === 'verified') {
      verifiedRows.push(res);
      if (res.archive_kcal > 20 && res.archive_servings && Math.abs(res.archive_servings - res.servings) <= 0.5) {
        archRatios.push(Math.abs(res.per_serving.kcal - res.archive_kcal) / res.archive_kcal);
      }
    } else if (res.status === 'rejected') {
      rejectedRows.push(res);
    } else {
      droppedRows.push(res);
    }
  }

  archRatios.sort((a, b) => a - b);
  const medianArchDiffPct = archRatios.length
    ? Math.round(archRatios[Math.floor(archRatios.length / 2)] * 1000) / 10
    : null;

  await writeJsonlGz(outPath, verifiedRows);
  const summaryPath = outPath.replace(/\.jsonl\.gz$/, '_summary.json');
  const summary = {
    input: recipes.length,
    verified: verifiedRows.length,
    rejected: rejectedRows.length,
    unverified_dropped: droppedRows.length,
    verified_rate_pct: Math.round((verifiedRows.length / Math.max(1, recipes.length)) * 1000) / 10,
    fast_path_pct: Math.round((totalFastPath / Math.max(1, recipes.length)) * 1000) / 10,
    avg_turns: Math.round((totalTurns / Math.max(1, recipes.length)) * 100) / 100,
    avg_searches: Math.round((totalSearches / Math.max(1, recipes.length)) * 100) / 100,
    archive_matched_count: archRatios.length,
    median_archive_kcal_diff_pct: medianArchDiffPct,
    sample_rejected: rejectedRows.slice(0, 15).map(x => ({ rep_id: x.rep_id, reason: x.reason })),
    sample_dropped: droppedRows.slice(0, 15).map(x => ({ rep_id: x.rep_id, reason: x.reason })),
  };
  await writeFile(summaryPath, JSON.stringify(summary, null, 2));
  console.log('Stage 2 agent conversion complete:', JSON.stringify({
    input: summary.input,
    verified: summary.verified,
    rejected: summary.rejected,
    unverified_dropped: summary.unverified_dropped,
    verified_rate_pct: summary.verified_rate_pct,
    fast_path_pct: summary.fast_path_pct,
    avg_turns: summary.avg_turns,
    avg_searches: summary.avg_searches,
    median_archive_kcal_diff_pct: summary.median_archive_kcal_diff_pct,
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
