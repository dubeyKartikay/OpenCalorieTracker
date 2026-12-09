import { createReadStream, existsSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip } from 'node:zlib';
import { z } from 'zod';
import { loadReferenceDb } from './referenceDb.mjs';
import { calculateAndVerifyRow, ALLOWED_CATEGORIES, ALLOWED_METHODS, ALLOWED_ROLES } from './nutritionEngine.mjs';
import { createOpenCodeAgentServer, DEFAULT_MODEL, DEFAULT_EFFORT, extractJsonObject } from './openCodeClient.mjs';
import { buildIngredientCacheFromCheckpoint, renderSlimCandidate } from './ingredientCache.mjs';

const DEFAULT_USDA = 'tools/india-pipeline/dist/sources/sr-legacy/FoodData_Central_sr_legacy_food_csv_2018-04';
const DEFAULT_IFCT = 'tools/india-pipeline/dist/sources/ifct.csv';

const SYSTEM_PROMPT = `You are a culinary nutritionist performing a targeted QA re-conversion of a recipe that was flagged during a post-build database audit. Never compute calories or macros yourself — map every ingredient accurately for our deterministic USDA SR Legacy / IFCT 2017 nutrition calculator.

ACTIONS (return STRICT JSON ONLY, no markdown or prose):
1. {"action":"search","queries":["..."]} — search USDA/IFCT for exact profiles (up to 6 queries). ALWAYS search when the pre-fetched candidates lack the exact right preparation state or food!
2. {"action":"inspect_source"} — read the complete untruncated raw recipe and instructions.
3. {"action":"submit","spec":{"servings":4,"category":"main_dish","cooking_method":"simmered_stew","unmeasured_salt":false,"ingredients":[{"source_index":0,"raw":"<verbatim source line>","role":"consumed","profile_id":"fdc:...","grams":100,"portion_note":""}],"notes":""}}
4. {"action":"confirm"} — commit your verified spec after reviewing the calculated breakdown.
5. {"action":"reject","reason":"short factual reason"} — reject ONLY if the source recipe is genuinely broken, contradictory, or unquantifiable.

NECESSARY CONDITIONS:
- category: ${ALLOWED_CATEGORIES.join(', ')}
- cooking_method: ${ALLOWED_METHODS.join(', ')}
- role: ${ALLOWED_ROLES.join(', ')}
- Account for every source_index (0..N-1) with verbatim raw text. Use ONLY real fdc:/ifct: IDs shown in candidates or search results (prefer ifct: for South Asian foods).
- Bulk/container yields: when the audit flag indicates a bulk container/weight yield or bogus servings=1 (e.g. "1 cake", "1 loaf", "2 pans", "25 gallons", "5 lbs", or servings=1 for a multi-kg batch), infer realistic single-person servings (e.g. 1 cake/loaf = 10-12 slices, 1 pan casserole = 8-12 servings, 1 cup punch = 240 ml).
- Exact preparation state & edible yield:
  * Cooked/pan-fried/baked/crumbled/drained bacon: search and use a COOKED bacon profile (e.g. "Pork, cured, bacon, cooked, pan-fried" or "baked") with COOKED yield grams (~30-35% of raw weight, ~8g per cooked slice), NOT raw unprepared pork bacon!
  * Bone-in meats/poultry/whole birds: use edible meat yield grams (deduct inedible bones and rendered-off drippings/excess fat).
  * Liquid/jarred sauces & broths (e.g. jarred Alfredo sauce, liquid beef broth): NEVER map to dry powder/bouillon mix! Search for prepared/ready-to-serve profiles or map to accurate liquid equivalent.
  * Bare pizza crust/dough: map to pizza dough/flatbread/bread profile — NEVER a cheese-topped finished pizza!
  * Plain water: use role="water_or_ice" (profile_id=null), NEVER "Crackers, water biscuits"! When large amounts of boiling water are used ONLY to boil pasta/lobster/crawfish/vegetables and then DRAINED (not eaten in the dish), set role="water_or_ice" with grams=0 (or only the small absorbed water weight) so drained pot water does not inflate serving_g!
  * Unsalted butter: map to Butter, without salt — NEVER table salt!
  * Soaked & boiled dried salt cod (bacalao): soaking & boiling removes ~70-80% of salt; either map to cooked/fresh cod + reasonable retained salt or search for cooked/desalted cod profile so sodium is realistic (not unsoaked raw dried salt cod!).
  * Salt crusts / discarded brines / discarded soy marinades / deep-fry or jar-packing oil baths: use brine_discarded (profile_id=null, grams=0 — e.g. for a 3 kg salt crust that is cracked off and discarded!), marinade_discarded, deep_fry_bath, or shallow_fry_oil — NEVER log 3 cups of frying oil or 3 kg of salt crust as consumed!
  * Vegan / vegetarian ingredients (vegan pepperoni, vegan sausage, vegan butter, veggie broth): map to plant-based/meatless/margarine/vegetable broth profiles (search USDA meatless/vegetarian profiles), NOT animal meat/butter!
- Verify carefully against the full recipe: if the audit flag turns out to be a false positive (e.g. genuine olive-oil cake where oil is baked into the batter), keep the true culinary mapping!`;

const actionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('search'),
    queries: z.array(z.string().trim().min(1).max(80)).min(1).max(8),
  }),
  z.object({ action: z.literal('inspect_source') }),
  z.object({ action: z.literal('submit'), spec: z.record(z.string(), z.any()) }),
  z.object({ action: z.literal('confirm') }),
  z.object({
    action: z.literal('reject'),
    reason: z.string().trim().min(1).transform(s => s.slice(0, 300)),
  }),
]);

const RATE_LIMIT_RE = /429|rate[_ -]?limit|cooling\s+down|too\s+many\s+requests|quota|overload|capacity|502|503|504|timeout|aborted|transport|ECONN|socket|fetch\s+failed|No assistant text returned/i;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function withBackoff(label, id, brake, fn, maxAttempts = 5) {
  const backoffs = [4000, 12000, 25000, 45000, 75000];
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
      if (isTransient && !/No assistant text returned/i.test(err.message || '')) {
        brake.pauseUntil = Math.max(brake.pauseUntil, Date.now() + Math.min(30000, base));
      }
      const jitter = Math.floor(Math.random() * 2000);
      if (attempt >= 2) {
        console.warn(`[Reconvert ${label} retry ${attempt}/${maxAttempts}] ${id}: ${err.message?.slice(0, 100)} — waiting ${Math.round((base + jitter) / 1000)}s`);
      }
      await sleep(base + jitter);
    }
  }
  throw lastErr;
}

function finalizeVerifiedRow(recipe, ver, specNotes, { turns, searches, inspectedSource, elapsedMs, auditCategories }) {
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
    reviewed_before_commit: false,
    fast_path: false,
    reconverted_from_audit: auditCategories,
    elapsed_ms: elapsedMs,
    assumptions: ver.assumptions,
    warnings: ver.warnings,
    notes: specNotes || '',
    ...ver.result,
  };
}

function buildReconvertPrompt(recipe, prevRow, flags, refDb, cache) {
  const isSouthAsian = /^(?:indian|pakistani|nepalese|bangladeshi|sri lankan|india)$/i.test(recipe.cuisine || '');
  // Use fresh USDA/IFCT search candidates (NOT blindly trusting cached mappings that might be poisoned by the flagged error)
  const linesBlock = (recipe.ingredients || []).map((raw, idx) => {
    const freshHits = refDb.searchFoods(raw, 4, { preferIfct: isSouthAsian });
    const candText = freshHits.length
      ? freshHits.map(h => `  - ${renderSlimCandidate(h)}`).join('\n')
      : '  - (no match — call "search")';
    return `[${idx}] ${raw}\n${candText}`;
  }).join('\n');

  const fullInstr = recipe.instructions ? String(recipe.instructions) : null;
  const instrLimit = 2200;
  const instrTruncated = Boolean(fullInstr && fullInstr.length > instrLimit);

  const meta = {
    id: recipe.rep_id,
    title: recipe.canonical_name,
    cuisine: recipe.cuisine,
    servings: recipe.servings,
    stated_servings: recipe.stated_servings,
    archive_servings: recipe.archive_servings,
    archive_yield: recipe.archive_yield,
    archive_kcal: recipe.archive_kcal,
    allow_servings_override: Boolean(recipe.allow_servings_override),
    instructions: fullInstr ? (instrTruncated ? `${fullInstr.slice(0, instrLimit)}… [TRUNCATED — call inspect_source]` : fullInstr) : null,
  };

  const prevSummary = prevRow
    ? {
        servings: prevRow.servings,
        serving_g: prevRow.serving_g,
        per_serving: prevRow.per_serving,
        top_components: (prevRow.components || []).slice(0, 12).map(c => ({
          idx: c.source_index,
          raw: c.source_raw,
          role: c.role,
          profile_id: c.profile_id,
          profile_name: c.profile_name,
          grams: c.grams,
        })),
      }
    : null;

  const flagText = flags
    .map((f, i) => `${i + 1}. [${f.category}] ${f.reason}${f.hint ? ` | HINT: ${f.hint}` : ''}`)
    .join('\n');

  return `TARGETED QA RE-CONVERSION:
AUDIT FLAGS ON PREVIOUS CONVERSION:
${flagText}

PREVIOUS CONVERSION SUMMARY:
${JSON.stringify(prevSummary)}

RECIPE:
${JSON.stringify(meta)}

INGREDIENTS (fresh USDA/IFCT candidates; call "search" for any missing or better preparation state):
${linesBlock}

Fix ALL real defects above (use "search" for cooked bacon / liquid sauce / meatless / bread / unsalted butter / desalted fish profiles as needed, and "inspect_source" if instructions were truncated). Return STRICT JSON ONLY.`;
}

async function processFlaggedRecipe(recipe, prevRow, flags, refDb, cache, server, maxTurns, brake) {
  const isSouthAsian = /^(?:indian|pakistani|nepalese|bangladeshi|sri lankan|india)$/i.test(recipe.cuisine || '');
  const auditCategories = [...new Set(flags.map(f => f.category))];
  let sess;
  try {
    sess = await withBackoff('session', recipe.rep_id, brake, () => server.startSession(150000, 'world-audit-reconverter'));
  } catch (err) {
    return { rep_id: recipe.rep_id, status: 'transient_error', reason: `llm_error_session: ${err.message}` };
  }

  const t0 = Date.now();
  let nextPrompt = buildReconvertPrompt(recipe, prevRow, flags, refDb, cache);
  let lastErrors = [];
  let searchesUsed = 0;
  let inspectedSource = false;

  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      let rawResp;
      try {
        rawResp = await withBackoff(`turn${turn}`, recipe.rep_id, brake, () => sess.ask(nextPrompt, 150000));
      } catch (err) {
        return { rep_id: recipe.rep_id, status: 'transient_error', reason: `llm_error_turn_${turn}: ${err.message}` };
      }

      const obj = extractJsonObject(rawResp);
      const parsedAction = obj ? actionSchema.safeParse(obj) : null;
      if (!parsedAction || !parsedAction.success) {
        lastErrors = [`invalid_action_json_turn_${turn}`];
        nextPrompt = 'Invalid JSON. Return STRICT JSON ONLY: {"action":"search","queries":[...]}, {"action":"inspect_source"}, {"action":"submit","spec":{...}}, or {"action":"reject","reason":"..."}.';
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
          reconverted_from_audit: auditCategories,
          elapsed_ms: Date.now() - t0,
        };
      }
      if (act.action === 'inspect_source') {
        inspectedSource = true;
        const fullSource = {
          rep_id: recipe.rep_id,
          original_title: recipe.original_title || recipe.canonical_name,
          canonical_name: recipe.canonical_name,
          cuisine: recipe.cuisine,
          stated_servings: recipe.stated_servings ?? null,
          servings: recipe.servings ?? null,
          archive_servings: recipe.archive_servings ?? null,
          archive_yield: recipe.archive_yield ?? null,
          archive_kcal: recipe.archive_kcal ?? null,
          ingredients_verbatim: (recipe.ingredients || []).map((line, i) => `[${i}] ${line}`),
          full_instructions: recipe.instructions || '(no instructions available)',
        };
        nextPrompt = `FULL RAW SOURCE RECORD:\n${JSON.stringify(fullSource, null, 2)}\n\nNow return STRICT JSON with action "search", "submit", or "reject".`;
        continue;
      }
      if (act.action === 'search') {
        searchesUsed += act.queries.length;
        const blocks = act.queries.map(q => {
          const hits = refDb.searchFoods(q, 10, { preferIfct: isSouthAsian });
          const fmt = hits.length
            ? hits.map(h => `  - ${renderSlimCandidate(h)}`).join('\n')
            : '  - (no results — try simpler USDA wording)';
          return `QUERY "${q}":\n${fmt}`;
        });
        nextPrompt = `SEARCH RESULTS:\n${blocks.join('\n\n')}\n\nNow return STRICT JSON with action "submit" (or another "search" or "reject").`;
        continue;
      }
      if (act.action === 'submit') {
        const ver = calculateAndVerifyRow(recipe, act.spec, refDb);
        if (ver.verified) {
          return finalizeVerifiedRow(recipe, ver, act.spec.notes || '', {
            turns: turn, searches: searchesUsed, inspectedSource, elapsedMs: Date.now() - t0, auditCategories,
          });
        }
        lastErrors = ver.errors;
        if (turn === maxTurns) break;
        nextPrompt = `VERIFICATION FAILED (turn ${turn}/${maxTurns}).\nERRORS:\n${ver.errors.map((e, i) => `${i + 1}. ${e}`).join('\n')}\nFix ALL errors and submit corrected spec (or call "search" / "reject"). STRICT JSON ONLY.`;
      }
    }

    return {
      rep_id: recipe.rep_id,
      status: 'unverified_dropped',
      reason: lastErrors.join(' | ').slice(0, 400) || 'max_turns_exceeded',
      turns: maxTurns,
      searches: searchesUsed,
      inspected_source: inspectedSource,
      reconverted_from_audit: auditCategories,
      elapsed_ms: Date.now() - t0,
    };
  } finally {
    await sess.close();
  }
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

const SERVINGS_OVERRIDE_CATS = new Set([
  'bulk_yield_servings1',
  'bulk_yield_multi_unit',
  'extreme_kcal_or_weight_other',
  'extreme_sodium_defect',
]);

async function main() {
  const { values } = parseArgs({
    options: {
      'audit-report': { type: 'string' },
      screened: { type: 'string', default: 'tools/world-pipeline/dist/world_stage1b_screened.jsonl.gz' },
      verified: { type: 'string', default: 'tools/world-pipeline/dist/world_stage2_verified.jsonl.gz' },
      'out-checkpoint': { type: 'string' },
      'include-vegan': { type: 'boolean', default: true },
      usda: { type: 'string', default: DEFAULT_USDA },
      ifct: { type: 'string', default: DEFAULT_IFCT },
      model: { type: 'string', default: DEFAULT_MODEL },
      effort: { type: 'string', default: DEFAULT_EFFORT },
      concurrency: { type: 'string', default: '12' },
      'max-turns': { type: 'string', default: '7' },
    },
  });

  if (!values['audit-report'] || !values['out-checkpoint']) {
    throw new Error('Required: --audit-report <json> --out-checkpoint <jsonl>');
  }

  const report = JSON.parse(await readFile(resolve(values['audit-report']), 'utf8'));
  const flagsById = new Map();
  const addFlag = (repId, flag) => {
    if (!repId) return;
    if (!flagsById.has(repId)) flagsById.set(repId, []);
    flagsById.get(repId).push(flag);
  };

  for (const [cat, items] of Object.entries(report.flagged_by_category || {})) {
    for (const item of items) {
      addFlag(item.rep_id, { category: cat, reason: item.reason, hint: item.hint || '' });
    }
  }
  if (values['include-vegan'] && Array.isArray(report.diagnostics?.vegan_veg_real_mapping_errors)) {
    for (const item of report.diagnostics.vegan_veg_real_mapping_errors) {
      addFlag(item.rep_id, {
        category: 'vegan_veg_mapping',
        reason: `Vegan/vegetarian ingredient "${item.raw}" was mapped to animal profile "${item.profile}" (${item.grams}g).`,
        hint: 'Search for a plant-based/meatless/vegetable/margarine USDA profile matching the vegan/vegetarian ingredient (or reject if non-vegan ingredient genuinely contradicts dietary title).',
      });
    }
  }

  const ckptPath = resolve(values['out-checkpoint']);
  await mkdir(dirname(ckptPath), { recursive: true });
  const doneIds = new Set();
  if (existsSync(ckptPath)) {
    const rl = createInterface({ input: createReadStream(ckptPath), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec.rep_id && rec.status !== 'transient_error') doneIds.add(rec.rep_id);
      } catch {}
    }
  }

  const todoIds = [...flagsById.keys()].filter(id => !doneIds.has(id));
  console.log(`Audit reconversion: ${flagsById.size} total flagged dishes, ${doneIds.size} already reconverted, ${todoIds.length} remaining.`);
  if (todoIds.length === 0) {
    console.log('All flagged dishes already reconverted!');
    return;
  }

  console.log('Loading reference DB + screened recipes + previous verified rows...');
  const refDb = await loadReferenceDb({ usdaDir: resolve(values.usda), ifctCsv: resolve(values.ifct) });
  const todoSet = new Set(todoIds);
  const screenedMap = new Map();
  for (const r of await readJsonlAny(resolve(values.screened))) {
    if (todoSet.has(r.rep_id)) screenedMap.set(r.rep_id, r);
  }
  const prevMap = new Map();
  for (const r of await readJsonlAny(resolve(values.verified))) {
    if (todoSet.has(r.rep_id)) prevMap.set(r.rep_id, r);
  }

  const workItems = todoIds
    .map(id => {
      const recipe = screenedMap.get(id);
      if (!recipe) return null;
      const flags = flagsById.get(id);
      const allowOverride = flags.some(f => SERVINGS_OVERRIDE_CATS.has(f.category));
      return {
        recipe: allowOverride ? { ...recipe, allow_servings_override: true } : recipe,
        prevRow: prevMap.get(id) || null,
        flags,
      };
    })
    .filter(Boolean);

  console.log(`Starting OpenCode server with model=${values.model} reasoning_effort=${values.effort} concurrency=${values.concurrency}`);
  const server = await createOpenCodeAgentServer({
    agentName: 'world-audit-reconverter',
    systemPrompt: SYSTEM_PROMPT,
    model: values.model,
    reasoningEffort: values.effort,
  });

  const concurrency = Number(values.concurrency) || 12;
  const maxTurns = Number(values['max-turns']) || 7;
  const brake = { pauseUntil: 0, retries: 0, circuitOpen: false };
  let completed = 0;
  let verifiedCount = 0;
  let rejectedCount = 0;
  let droppedCount = 0;
  let transientCount = 0;
  let consecutiveTransient = 0;
  let circuitTripped = false;
  const t0 = Date.now();

  try {
    await runPool(workItems, concurrency, async (item) => {
      if (brake.circuitOpen) return;
      const res = await processFlaggedRecipe(item.recipe, item.prevRow, item.flags, refDb, null, server, maxTurns, brake);
      if (res.status === 'transient_error') {
        transientCount++;
        consecutiveTransient++;
        console.error(`[Reconvert transient skip] ${res.rep_id}: ${res.reason?.slice(0, 140)}`);
        if (consecutiveTransient >= 25 && !brake.circuitOpen) {
          brake.circuitOpen = true;
          circuitTripped = true;
          console.error('[Reconvert circuit breaker] 25 consecutive failures — stopping cleanly.');
        }
        return;
      }
      consecutiveTransient = 0;
      await appendFile(ckptPath, `${JSON.stringify(res)}\n`);
      completed++;
      if (res.status === 'verified') verifiedCount++;
      else if (res.status === 'rejected') rejectedCount++;
      else droppedCount++;

      if (completed % 25 === 0 || completed + transientCount >= workItems.length) {
        const elapsedS = (Date.now() - t0) / 1000;
        const rate = completed / Math.max(0.1, elapsedS);
        const rem = Math.max(0, workItems.length - completed);
        const etaMin = (rem / Math.max(0.01, rate) / 60).toFixed(1);
        console.log(
          `Reconvert progress: ${doneIds.size + completed}/${flagsById.size} (+${completed}/${workItems.length}, ${rate.toFixed(2)}/s, ETA ${etaMin}m) | verified=${verifiedCount} rejected=${rejectedCount} dropped=${droppedCount} transient=${transientCount} retries=${brake.retries}`,
        );
      }
    });
  } finally {
    server.close();
    refDb.close();
  }

  if (transientCount > 0) {
    console.error(`Reconvert incomplete: ${transientCount} transient skips (circuitTripped=${circuitTripped}).`);
    process.exit(circuitTripped ? 2 : 3);
  }
  console.log(`Reconvert COMPLETE: verified=${verifiedCount}, rejected=${rejectedCount}, dropped=${droppedCount}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
