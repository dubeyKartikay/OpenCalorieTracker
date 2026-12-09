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
import { renderSlimCandidate } from './ingredientCache.mjs';

const DEFAULT_USDA = 'tools/india-pipeline/dist/sources/sr-legacy/FoodData_Central_sr_legacy_food_csv_2018-04';
const DEFAULT_IFCT = 'tools/india-pipeline/dist/sources/ifct.csv';

const SYSTEM_PROMPT = `You are an expert Indian culinary nutritionist performing a targeted QA re-conversion of an Indian recipe flagged during a post-build database audit. Never compute calories or macros yourself — map every ingredient accurately to IFCT 2017 (preferred for Indian ingredients) or USDA SR Legacy profiles for our deterministic water-physics nutrition calculator.

ACTIONS (return STRICT JSON ONLY, no markdown or prose):
1. {"action":"search","queries":["..."]} — search IFCT 2017 & USDA SR Legacy for exact profiles (up to 6 queries). ALWAYS search when pre-fetched candidates lack an exact Indian food or preparation state!
2. {"action":"submit","spec":{"servings":4,"category":"curry_stew","cooking_method":"simmered_stew","unmeasured_salt":false,"ingredients":[{"source_index":0,"raw":"<verbatim source line>","role":"consumed","profile_id":"ifct:...","grams":100,"portion_note":""}],"notes":""}}
3. {"action":"reject","reason":"short factual reason"} — reject ONLY if the source recipe is genuinely broken/incomplete (e.g., a stuffed paratha recipe completely omitting wheat flour/dough, or missing its core dish ingredients) or unquantifiable.

NECESSARY CONDITIONS:
- category: ${ALLOWED_CATEGORIES.join(', ')}
- cooking_method: ${ALLOWED_METHODS.join(', ')}
- role: ${ALLOWED_ROLES.join(', ')}
- Account for EVERY source_index (0..N-1) with verbatim raw text. If a single raw line is a mashed block of multiple ingredients, you MAY emit multiple entries sharing the same source_index!
- Use ONLY real ifct:/fdc: IDs shown in candidates or search results (STRONGLY prefer ifct: for Indian dals, spices, flours, vegetables, paneer, ghee, tamarind, jaggery, coconut, curry leaves, methi leaves, etc.).
- Indian culinary accuracy & common parser-bug fixes:
  * **Deep-fried dishes (puri, vada, samosa, kachori, jalebi, pakora, bhajji, sev, chakli, gulab jamun):** Set cooking_method="deep_fried". For oil listed "for frying / deep frying", use role="deep_fry_bath" with grams=0 (our engine models realistic USDA ~11% oil absorption automatically!). NEVER log 1–2 cups of frying oil as consumed! Even if the recipe omitted an oil line, setting cooking_method="deep_fried" automatically models oil absorption.
  * **Sugar syrups (rasgulla, gulab jamun, jalebi, chashni):** Model ONLY the retained sugar/syrup actually eaten with the sweet (typically 30–50% of excess soaking syrup if recipe specifies a huge soaking bath), or realistic servings for bulk sweet batches.
  * **Tamarind:** "1 cup tamarind water / tamarind extract" is mostly water infused with ~15–25g tamarind pulp (NOT 240g solid tamarind pulp!). "1 lemon-sized ball of tamarind" is ~15–20g of Tamarind pulp (ifct:E064), NEVER a lemon!
  * **Small onions (shallots / sambar onions), baby brinjals, florets, pieces:** 1 small shallot = ~15–20g (NOT 110g large onion); 1 baby/small Indian brinjal = ~40–50g (NOT 180g globe eggplant); 1 cauliflower floret = ~20–25g (NOT 400g whole head); 1 jackfruit bulb/piece = ~25–30g (NOT 500g whole fruit).
  * **Missing-space fractions & metric lengths & sachets:** "11/2" = 1.5, "21/2" = 2.5 (NOT 5.5 or 10.5!); "25 mm piece ginger" = 1 inch ≈ 10–12g; "25 mm cinnamon" ≈ 2g; "1 packet Eno" = 5g (NOT 100g!); "1 sachet Maggi masala" = 6g.
  * **Explicit parenthetical weights:** Always honor explicit weights in the text (e.g. "1 large eggplant (~600 grams)" = 600g).
  * **Fresh leaves vs dry spices:** Fresh methi (fenugreek leaves) = ifct:C020 (~30g/cup), NEVER dry fenugreek seeds! Fresh green chutney (mint/coriander) = fresh coriander/mint leaves (~30–50 kcal/100g), NEVER dry coriander seeds! Fresh turmeric root (kachi haldi) = fresh rhizome (search raw ginger/fresh turmeric ~70–80 kcal/100g), NEVER dry turmeric powder! Fresh/frozen coconut or curd = coconut/yogurt, NEVER curry leaves!
  * **Vegetarian Indian dishes:** NEVER map vegetarian ingredients (soya chaap, maas/sour milk, pooranam, yellow gravy, veg broth, gunde/lasoda) to meat/poultry/fish/chicken broth! Search for soy/tofu/dairy/lentil/vegetable profiles.
  * **Inedible baking salt/sand beds & salt-to-taste:** Use role="brine_discarded" (profile_id=null, grams=0) for inedible salt/sand baking beds or discarded brines. For unmeasured "Salt to taste / as required", set unmeasured_salt=true AND map that salt line as role="garnish_optional", profile_id=null, grams=0 (NEVER role="consumed" with profile_id=null!).
  * **Plain water / broth:** Use role="water_or_ice" (profile_id=null, water grams) so soups, rasams, kanjis, and beverages have realistic serving_g! (Only use grams=0 if boiling water is drained and discarded.)
  * **Sprouted beans / legumes (moong sprouts, matki/moth sprouts, chana sprouts):** 1 cup of sprouted beans weighs ~100–125g (high moisture, ~30–100 kcal/100g) — search for a SPROUTED bean/legume USDA profile (e.g., "Mung beans, mature seeds, sprouted, raw") or convert to true dry-bean equivalent (~40–50g dry per cup of sprouts, NOT 200g dry uncooked beans per cup!).
  * **Incomplete / broken source recipes:** If the audit flag notes that a source recipe is genuinely missing its core title ingredient (e.g., a stuffed paratha with zero flour/dough, a bajra chakli with zero bajra flour, or a vermicelli soup with zero vermicelli and zero broth), call {"action":"reject","reason":"..."} — NEVER fabricate missing core ingredients!
  * **Bulk yields / unrealistic servings=1 or 2:** When allow_servings_override=true and a full pot/batch of sweet, pickle, chutney, curry, or paratha is divided by 1–2 servings, infer realistic single-person Indian servings!`;

const actionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('search'),
    queries: z.array(z.string().trim().min(1).max(80)).min(1).max(8),
  }),
  z.object({ action: z.literal('submit'), spec: z.record(z.string(), z.any()) }),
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
        console.warn(`[IndiaReconvert ${label} retry ${attempt}/${maxAttempts}] ${id}: ${err.message?.slice(0, 100)} — waiting ${Math.round((base + jitter) / 1000)}s`);
      }
      await sleep(base + jitter);
    }
  }
  throw lastErr;
}

const INDIA_CAT_TO_ENGINE = {
  curry: 'curry_stew',
  dal: 'curry_stew',
  sabzi: 'side_dish',
  rice: 'rice_grain',
  flatbread: 'bread_baked',
  breakfast: 'breakfast',
  snack: 'appetizer_snack',
  sweet: 'dessert_sweet',
  beverage: 'beverage',
  chutney_pickle: 'sauce_condiment',
  raita_salad: 'salad',
  soup_rasam: 'soup',
  other: 'main_dish',
};

const SERVINGS_OVERRIDE_CATS = new Set([
  'bulk_servings_1',
  'bulk_container_yield',
  'bulk_sweet_pickle_chutney',
  'servings_raw_contradiction',
  'extreme_serving_g_high',
  'extreme_kcal_high',
  'extreme_sodium_nulled_over_4500',
  'extreme_sodium_active',
  'undiscarded_sugar_syrup',
]);

function buildPrompt(dish, corpusRow, flags, refDb) {
  const linesBlock = (dish.ingredients || []).map((raw, idx) => {
    const cleanRaw = String(raw || '').replace(/[\u200B-\u200D\uFEFF]/g, '');
    const freshHits = refDb.searchFoods(cleanRaw, 4, { preferIfct: true });
    const candText = freshHits.length
      ? freshHits.map(h => `  - ${renderSlimCandidate(h)}`).join('\n')
      : '  - (no match — call "search")';
    return `[${idx}] ${cleanRaw}\n${candText}`;
  }).join('\n');

  const meta = {
    rep_id: dish.rep_id,
    canonical_name: dish.canonical_name,
    rep_name: dish.rep_name,
    dish_category: dish.dish_category,
    suggested_engine_category: INDIA_CAT_TO_ENGINE[dish.dish_category] || 'main_dish',
    cuisine_region: dish.cuisine_region,
    cooking_method: dish.cooking_method,
    servings: dish.servings,
    servings_raw: corpusRow?.servings_raw || null,
    diet_hint: corpusRow?.diet_hint || null,
    allow_servings_override: Boolean(dish.allow_servings_override),
  };

  const prevNut = dish.nutrition
    ? {
        servings: dish.nutrition.servings,
        serving_g: dish.nutrition.serving_g,
        per_serving: dish.nutrition.per_serving,
        components: (dish.nutrition.components || []).slice(0, 14).map(c => ({
          raw: c.raw,
          id: c.id,
          grams: c.grams,
          method: c.method,
        })),
      }
    : null;

  const flagText = flags
    .map((f, i) => `${i + 1}. [${f.category}] ${f.reason}${f.hint ? ` | HINT: ${f.hint}` : ''}`)
    .join('\n');

  return `TARGETED INDIA QA RE-CONVERSION:
AUDIT FLAGS ON PREVIOUS CONVERSION:
${flagText}

PREVIOUS CONVERSION:
${JSON.stringify(prevNut)}

DISH:
${JSON.stringify(meta)}

INGREDIENTS (fresh IFCT 2017 / USDA SR Legacy candidates; call "search" for any missing or better Indian profile):
${linesBlock}

Fix ALL defects above and return STRICT JSON ONLY (action: "search", "submit", or "reject").`;
}

async function processIndiaDish(dish, corpusRow, flags, refDb, server, maxTurns, brake) {
  const auditCategories = [...new Set(flags.map(f => f.category))];
  let sess;
  try {
    sess = await withBackoff('session', dish.rep_id, brake, () => server.startSession(150000, 'india-audit-reconverter'));
  } catch (err) {
    return { rep_id: dish.rep_id, status: 'transient_error', reason: `llm_error_session: ${err.message}` };
  }

  const t0 = Date.now();
  let nextPrompt = buildPrompt(dish, corpusRow, flags, refDb);
  let lastErrors = [];
  let searchesUsed = 0;

  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      let rawResp;
      try {
        rawResp = await withBackoff(`turn${turn}`, dish.rep_id, brake, () => sess.ask(nextPrompt, 150000));
      } catch (err) {
        return { rep_id: dish.rep_id, status: 'transient_error', reason: `llm_error_turn_${turn}: ${err.message}` };
      }

      const obj = extractJsonObject(rawResp);
      const parsedAction = obj ? actionSchema.safeParse(obj) : null;
      if (!parsedAction || !parsedAction.success) {
        lastErrors = [`invalid_action_json_turn_${turn}`];
        nextPrompt = 'Invalid JSON. Return STRICT JSON ONLY: {"action":"search","queries":[...]}, {"action":"submit","spec":{...}}, or {"action":"reject","reason":"..."}.';
        continue;
      }

      const act = parsedAction.data;
      if (act.action === 'reject') {
        return {
          rep_id: dish.rep_id,
          status: 'rejected',
          reason: act.reason,
          turns: turn,
          searches: searchesUsed,
          reconverted_from_audit: auditCategories,
          elapsed_ms: Date.now() - t0,
        };
      }
      if (act.action === 'search') {
        searchesUsed += act.queries.length;
        const blocks = act.queries.map(q => {
          const hits = refDb.searchFoods(q, 10, { preferIfct: true });
          const fmt = hits.length
            ? hits.map(h => `  - ${renderSlimCandidate(h)}`).join('\n')
            : '  - (no results — try simpler IFCT/USDA wording)';
          return `QUERY "${q}":\n${fmt}`;
        });
        nextPrompt = `SEARCH RESULTS:\n${blocks.join('\n\n')}\n\nNow return STRICT JSON with action "submit" (or another "search" or "reject").`;
        continue;
      }
      if (act.action === 'submit') {
        const ver = calculateAndVerifyRow(dish, act.spec, refDb, { modelImplicitDeepFry: true });
        if (ver.verified) {
          return {
            rep_id: dish.rep_id,
            status: 'verified',
            turns: turn,
            searches: searchesUsed,
            reconverted_from_audit: auditCategories,
            elapsed_ms: Date.now() - t0,
            assumptions: ver.assumptions,
            warnings: ver.warnings,
            notes: act.spec.notes || '',
            ...ver.result,
          };
        }
        lastErrors = ver.errors;
        if (turn === maxTurns) break;
        nextPrompt = `VERIFICATION FAILED (turn ${turn}/${maxTurns}).\nERRORS:\n${ver.errors.map((e, i) => `${i + 1}. ${e}`).join('\n')}\nFix ALL errors and submit corrected spec (or call "search" / "reject"). STRICT JSON ONLY.`;
      }
    }

    return {
      rep_id: dish.rep_id,
      status: 'unverified_dropped',
      reason: lastErrors.join(' | ').slice(0, 400) || 'max_turns_exceeded',
      turns: maxTurns,
      searches: searchesUsed,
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

async function main() {
  const { values } = parseArgs({
    options: {
      'audit-report': { type: 'string' },
      catalog: { type: 'string', default: 'tools/india-pipeline/dist/curated/nutrition_v2/verified_nutrition_catalog.jsonl.gz' },
      corpus: { type: 'string', default: 'tools/india-pipeline/dist/curated/corpus.jsonl.gz' },
      'out-checkpoint': { type: 'string' },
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
  const targetSet = new Set(report.all_flagged_rep_ids || []);
  const flagsById = new Map();

  for (const [cat, items] of Object.entries(report.flagged_by_category || {})) {
    if (cat === 'duplicate_canonical_name') continue;
    for (const item of items) {
      if (!item.rep_id || (targetSet.size > 0 && !targetSet.has(item.rep_id))) continue;
      if (!flagsById.has(item.rep_id)) flagsById.set(item.rep_id, []);
      flagsById.get(item.rep_id).push({ category: cat, reason: item.reason, hint: item.hint || '' });
    }
  }
  for (const id of targetSet) {
    if (!flagsById.has(id)) {
      flagsById.set(id, [{ category: 'audit_flagged', reason: 'Flagged by India DB auditor', hint: 'Verify all ingredients, units, profiles, and servings.' }]);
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
  console.log(`India audit reconversion: ${flagsById.size} total flagged dishes, ${doneIds.size} already reconverted, ${todoIds.length} remaining.`);
  if (todoIds.length === 0) {
    console.log('All flagged Indian dishes already reconverted!');
    return;
  }

  console.log('Loading IFCT 2017 + USDA SR Legacy reference DB + India catalog + raw corpus...');
  const refDb = await loadReferenceDb({ usdaDir: resolve(values.usda), ifctCsv: resolve(values.ifct) });
  const todoSet = new Set(todoIds);

  const catalogMap = new Map();
  for (const d of await readJsonlAny(resolve(values.catalog))) {
    if (todoSet.has(d.rep_id)) catalogMap.set(d.rep_id, d);
  }
  const corpusMap = new Map();
  if (existsSync(resolve(values.corpus))) {
    for (const c of await readJsonlAny(resolve(values.corpus))) {
      if (todoSet.has(c.id)) corpusMap.set(c.id, c);
    }
  }

  const workItems = todoIds
    .map(id => {
      const dish = catalogMap.get(id);
      if (!dish) return null;
      const flags = flagsById.get(id);
      const allowOverride = flags.some(f => SERVINGS_OVERRIDE_CATS.has(f.category));
      return {
        dish: allowOverride ? { ...dish, allow_servings_override: true } : dish,
        corpusRow: corpusMap.get(id) || null,
        flags,
      };
    })
    .filter(Boolean);

  console.log(`Starting OpenCode server with model=${values.model} reasoning_effort=${values.effort} concurrency=${values.concurrency}`);
  const server = await createOpenCodeAgentServer({
    agentName: 'india-audit-reconverter',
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
      const res = await processIndiaDish(item.dish, item.corpusRow, item.flags, refDb, server, maxTurns, brake);
      if (res.status === 'transient_error') {
        transientCount++;
        consecutiveTransient++;
        console.error(`[IndiaReconvert transient skip] ${res.rep_id}: ${res.reason?.slice(0, 140)}`);
        if (consecutiveTransient >= 25 && !brake.circuitOpen) {
          brake.circuitOpen = true;
          circuitTripped = true;
          console.error('[IndiaReconvert circuit breaker] 25 consecutive failures — stopping cleanly.');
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
          `IndiaReconvert progress: ${doneIds.size + completed}/${flagsById.size} (+${completed}/${workItems.length}, ${rate.toFixed(2)}/s, ETA ${etaMin}m) | verified=${verifiedCount} rejected=${rejectedCount} dropped=${droppedCount} transient=${transientCount} retries=${brake.retries}`,
        );
      }
    });
  } finally {
    server.close();
    refDb.close();
  }

  if (transientCount > 0) {
    console.error(`IndiaReconvert incomplete: ${transientCount} transient skips (circuitTripped=${circuitTripped}).`);
    process.exit(circuitTripped ? 2 : 3);
  }
  console.log(`IndiaReconvert COMPLETE: verified=${verifiedCount}, rejected=${rejectedCount}, dropped=${droppedCount}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
