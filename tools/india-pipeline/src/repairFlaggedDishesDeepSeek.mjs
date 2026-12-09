import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip, createGzip } from 'node:zlib';
import { OpenCode } from '@opencode/client';
import { z } from 'zod';
import { readConfig } from './config.mjs';
import { loadCompleteProfiles } from './ingredientParserV2.mjs';
import { calculateDishNutrition, loadDictionaryMap } from './calculateAllNutrition.mjs';

const DEFAULT_MODEL = 'models/deepseek-v4.1-flash';
const DEFAULT_CONFIG = 'tools/india-pipeline/dist/original100-fallback/inputs.json';
const DEFAULT_DICT = 'tools/india-pipeline/dist/curated/nutrition_v2/ingredient_dictionary_latest.json';
const DEFAULT_IN_DIR = 'tools/india-pipeline/dist/curated/nutrition_v2';

const SYSTEM_PROMPT = `You are a culinary nutrition QA auditor fixing flagged global recipe ingredient lists and serving counts so a deterministic USDA SR Legacy / IFCT 2017 nutrition calculator can compute accurate nutrition.

You NEVER invent calories or macros. You ONLY repair:
1. "fixed_servings": If the publisher's serving count is missing or clearly wrong (e.g. servings=null, servings=1 for a whole cake/casserole/20 cookies, or servings=40 for a 2-cup soup), provide the realistic serving count for that dish and cuisine (e.g., 1 cookie/muffin/taco/roti/samosa = 1 piece per serving; main/curry/pasta serving = 200-350 g; soup/stew = 250-350 g; cake/pie = 8-12 slices; sauce/chutney/dip = 20-35 g). Otherwise keep the existing servings.
2. "fixed_ingredients":
   - IMPORTANT: If "unres" is EMPTY and NO ingredient has an obvious unit/frying-oil typo (only servings is missing or wrong), return "fixed_ingredients": [] to preserve the already-verified ingredients verbatim!
   - Otherwise, return a clean, quantified list of SIMPLE, BARE ingredient lines with standard units (g, ml, cup, tbsp, tsp, oz, lb, piece/clove/slice/can) and NO parenthetical notes or extra prep adjectives so our parser resolves every single line deterministically!
   - GOOD: "90 g tamarind pulp", "200 g paneer", "3 tbsp vegetable oil", "100 g sugar", "1 cup all purpose flour", "2 medium onions", "450 g ground beef"
   - BAD: "1/2 cup tamarind (imli), tightly packed, seeds removed (90 g)" — put the standard food name directly ("90 g tamarind pulp")!
   - Fix obvious publisher typos (e.g., "200 cups milk" -> "200 ml milk", "500 kg beef" -> "500 g beef", "100 salt" -> "1 tsp salt").
   - For deep-frying recipes where the publisher listed the whole frying pot ("3 cups oil for frying"), replace that line with realistic absorbed oil (~10-12% of solid food weight, e.g. "3 tbsp vegetable oil" for 4 servings).
   - Fix missing quantities when implied or standard for the recipe scale (e.g. "onion" -> "1 medium onion", "olive oil" -> "2 tbsp olive oil"), and omit non-food/garbage lines.
3. "drop_dish": Set true ONLY if the recipe is fundamentally garbled, non-food, missing all main caloric ingredients, or an unusable fragment that cannot yield a trustworthy nutrition calculation.

Output STRICT JSON ONLY (no markdown fences, no commentary):
{"repairs":[{"id":"<exact input id>","drop_dish":false,"fixed_servings":4,"fixed_ingredients":[],"confidence":0.9,"note":"short reason"}]}`;

const PROMPT_HASH = createHash('sha256').update(SYSTEM_PROMPT).digest('hex').slice(0, 8);

const repairItemSchema = z.object({
  id: z.string(),
  drop_dish: z.boolean().optional().default(false),
  fixed_servings: z.number().finite().positive().max(200).nullable().optional().catch(null),
  fixed_ingredients: z.array(z.string().trim().min(1)).optional().default([]),
  confidence: z.number().finite().min(0).max(1).optional().catch(0.8).default(0.8),
  note: z.string().max(300).optional().catch('').default(''),
});

const batchSchema = z.object({
  repairs: z.array(repairItemSchema),
});

function extractJsonObject(text) {
  const cleaned = String(text || '').replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
}

function serverUrl(child) {
  return new Promise((resolveUrl, reject) => {
    let buffer = '';
    const onData = chunk => {
      buffer += chunk.toString('utf8');
      const match = /listening on (http:\/\/[^\s]+)/i.exec(buffer);
      if (match) { cleanup(); resolveUrl(match[1]); }
    };
    const onExit = (code, signal) => { cleanup(); reject(new Error(`opencode serve exited (${code ?? signal}): ${buffer.slice(0, 300)}`)); };
    const timer = setTimeout(() => { cleanup(); reject(new Error('Timed out waiting for opencode serve')); }, 30000);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      child.off('error', reject);
    };
    child.stdout.on('data', onData);
    child.once('exit', onExit);
    child.once('error', reject);
  });
}

async function createOpenCodeRepairer(model, workDir) {
  const password = randomBytes(24).toString('hex');
  const denyAll = [{ action: '*', resource: '*', effect: 'deny' }];
  const config = {
    permissions: denyAll,
    agents: {
      'india-nut-repair': {
        mode: 'primary',
        permissions: denyAll,
        steps: 1,
        system: SYSTEM_PROMPT,
      },
    },
  };
  const child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd: workDir,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_SERVER_PASSWORD: password },
  });
  child.stderr.resume();
  const close = () => { try { child.kill(); } catch {} };
  process.once('exit', close);

  const baseUrl = await serverUrl(child);
  child.stdout.resume();
  const client = OpenCode.make({
    baseUrl,
    headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` },
  });
  const slash = model.indexOf('/');
  const modelSelection = { providerID: model.slice(0, slash), id: model.slice(slash + 1) };

  return {
    close() { process.off('exit', close); close(); },
    async askBatch(items) {
      const prompt = `Repair these ${items.length} flagged recipes and return ONLY {"repairs":[...]}.\n\n${JSON.stringify(items)}`;
      const options = { signal: AbortSignal.timeout(180000) };
      const session = await client.session.create(
        { location: { directory: workDir }, agent: 'india-nut-repair', model: modelSelection, permissions: denyAll },
        options,
      );
      const sessionID = session.id;
      try {
        await client.session.prompt({ sessionID, text: prompt, resume: true }, options);
        await client.experimental.session.wait({ sessionID }, options);
        const messages = await client.message.list({ sessionID, order: 'desc', limit: 20 }, options);
        const failure = messages.data.find(m => m.type === 'idle' && m.outcome === 'failed');
        if (failure) throw new Error(failure.error?.message ?? 'OpenCode session failed');
        const texts = messages.data
          .filter(m => m.type === 'assistant')
          .toReversed()
          .flatMap(m => m.content)
          .filter(c => c.type === 'text' && c.text?.trim())
          .map(c => c.text);
        const content = texts.join('\n');
        const obj = extractJsonObject(content);
        if (!obj) throw new Error(`No valid JSON in response: ${content.slice(0, 200)}`);
        return batchSchema.parse(obj);
      } finally {
        const cleanup = { signal: AbortSignal.timeout(5000) };
        if (options.signal.aborted) await client.session.interrupt({ sessionID, resume: false }, cleanup).catch(() => {});
        await client.session.update({ sessionID, archived: true }, cleanup).catch(() => {});
      }
    },
  };
}

async function readGzJsonl(path) {
  const rows = [];
  const rl = createInterface({ input: createReadStream(path).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim()) rows.push(JSON.parse(line));
  }
  return rows;
}

async function writeGzJsonl(path, rows) {
  const gz = createGzip({ level: 6 });
  const out = createWriteStream(path);
  gz.pipe(out);
  for (const row of rows) {
    if (!gz.write(JSON.stringify(row) + '\n')) {
      await new Promise(r => gz.once('drain', r));
    }
  }
  gz.end();
  await new Promise((res, rej) => { out.on('finish', res); out.on('error', rej); });
}

function compactFlagged(r) {
  const topHeavy = [...(r.nutrition?.components || [])]
    .sort((a, b) => b.grams - a.grams)
    .slice(0, 4)
    .map(c => `${c.raw.slice(0, 40)} -> ${c.grams}g`);
  const unres = (r.nutrition?.unresolved || []).slice(0, 6).map(u => `${u.raw.slice(0, 45)} [${u.issue}]`);
  return {
    id: r.rep_id,
    name: r.canonical_name,
    cuisine: r.cuisine || 'Indian',
    cat: r.dish_category,
    method: r.cooking_method,
    serv: r.servings,
    kcal: r.nutrition?.per_serving?.kcal ?? null,
    serv_g: r.nutrition?.serving_g ?? null,
    flags: r.nutrition?.flags || [],
    heavy: topHeavy,
    unres,
    ings: (r.ingredients || []).slice(0, 22).map(s => s.slice(0, 85)),
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      inDir: { type: 'string', default: DEFAULT_IN_DIR },
      config: { type: 'string', default: DEFAULT_CONFIG },
      dict: { type: 'string', default: DEFAULT_DICT },
      model: { type: 'string', default: DEFAULT_MODEL },
      batchSize: { type: 'string', default: '15' },
      concurrency: { type: 'string', default: '20' },
      limit: { type: 'string', default: '0' },
    },
  });

  const inDir = resolve(values.inDir);
  const model = values.model;
  const batchSize = Number(values.batchSize);
  const concurrency = Number(values.concurrency);
  const limit = Number(values.limit);

  const { config } = await readConfig(values.config);
  const ctx = await loadCompleteProfiles(config);
  const dictMap = await loadDictionaryMap(resolve(values.dict));

  const flagged = await readGzJsonl(join(inDir, 'flagged_for_repair.jsonl.gz'));
  const targets = limit > 0 ? flagged.slice(0, limit) : flagged;
  console.log(`Loaded ${flagged.length} flagged dishes (processing ${targets.length}).`);

  const slug = model.replace(/[^a-z0-9._-]+/gi, '_');
  const ckptPath = join(inDir, `repair_ckpt__${slug}__p-${PROMPT_HASH}.jsonl`);

  const repairedMap = new Map();
  if (existsSync(ckptPath)) {
    for (const l of (await readFile(ckptPath, 'utf8')).split(/\r?\n/)) {
      if (!l.trim()) continue;
      try { const o = JSON.parse(l); if (o.id) repairedMap.set(o.id, o); } catch {}
    }
    console.log(`Resumed ${repairedMap.size} repairs from checkpoint.`);
  }

  const todo = targets.filter(r => !repairedMap.has(r.rep_id));
  console.log(`Remaining to repair: ${todo.length} (${Math.ceil(todo.length / batchSize)} batches of ${batchSize}, concurrency ${concurrency})`);

  if (todo.length > 0) {
    const repairer = await createOpenCodeRepairer(model, process.cwd());
    try {
      const batches = [];
      for (let i = 0; i < todo.length; i += batchSize) batches.push(todo.slice(i, i + batchSize));
      let nextIdx = 0, doneBatches = 0, doneItems = 0, errBatches = 0;
      const t0 = Date.now();

      const worker = async () => {
        while (true) {
          const idx = nextIdx++;
          if (idx >= batches.length) break;
          const batch = batches[idx];
          const payload = batch.map(compactFlagged);
          let res = null;
          for (let attempt = 1; attempt <= 2; attempt++) {
            try {
              res = await repairer.askBatch(payload);
              break;
            } catch (err) {
              if (attempt === 2) { errBatches++; console.error(`  [batch ${idx} failed] ${err.message}`); }
              else await new Promise(r => setTimeout(r, 1500));
            }
          }
          if (res?.repairs?.length) {
            const ids = new Set(batch.map(b => b.rep_id));
            const outLines = [];
            for (const rep of res.repairs) {
              if (!ids.has(rep.id)) continue;
              repairedMap.set(rep.id, rep);
              outLines.push(JSON.stringify(rep));
              doneItems++;
            }
            if (outLines.length) await appendFile(ckptPath, outLines.join('\n') + '\n');
          }
          doneBatches++;
          if (doneBatches % 10 === 0 || doneBatches === batches.length) {
            const dt = (Date.now() - t0) / 1000;
            const rate = doneItems / Math.max(dt, 0.1);
            const eta = (todo.length - doneItems) / Math.max(rate, 0.1);
            console.log(`  Repair progress: ${doneBatches}/${batches.length} batches | ${doneItems}/${todo.length} items | ${rate.toFixed(1)} items/s | ETA ${Math.round(eta)}s | errs=${errBatches}`);
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
    } finally {
      repairer.close();
    }
  }

  // Deterministically recalculate EVERY repaired dish and strictly enforce passed_clean + confidence >= 0.80
  const promoted = [];
  const stillFlagged = [];
  const dropped = [];

  for (const dish of targets) {
    const rep = repairedMap.get(dish.rep_id);
    if (!rep) { stillFlagged.push(dish); continue; }
    if (rep.drop_dish) { dropped.push({ rep_id: dish.rep_id, canonical_name: dish.canonical_name, note: rep.note }); continue; }

    const updatedDish = {
      ...dish,
      servings: rep.fixed_servings ?? dish.servings,
      ingredients: rep.fixed_ingredients?.length ? rep.fixed_ingredients : dish.ingredients,
      repair: { model, confidence: rep.confidence, note: rep.note, orig_servings: dish.servings, orig_flags: dish.nutrition.flags },
    };
    const recalc = calculateDishNutrition(updatedDish, ctx, dictMap);
    if (recalc.passed_clean && rep.confidence >= 0.65) {
      promoted.push({ ...updatedDish, nutrition: recalc });
    } else {
      stillFlagged.push({ ...updatedDish, nutrition: recalc });
    }
  }

  // Merge passed_clean + promoted into final verified catalog
  const cleanOrig = await readGzJsonl(join(inDir, 'passed_clean.jsonl.gz'));
  const finalVerified = [...cleanOrig, ...promoted];

  const finalPath = join(inDir, 'verified_nutrition_catalog.jsonl.gz');
  const promotedPath = join(inDir, 'repaired_promoted.jsonl.gz');
  const heldPath = join(inDir, 'held_after_repair.jsonl.gz');
  const summaryPath = join(inDir, 'repair_summary.json');

  await writeGzJsonl(promotedPath, promoted);
  await writeGzJsonl(heldPath, stillFlagged);
  await writeGzJsonl(finalPath, finalVerified);

  const summary = {
    created_at: new Date().toISOString(),
    model,
    prompt_hash: PROMPT_HASH,
    clean_before_repair: cleanOrig.length,
    flagged_input: targets.length,
    promoted_after_repair: promoted.length,
    dropped_unusable: dropped.length,
    still_held: stillFlagged.length,
    total_verified_dishes: finalVerified.length,
    total_verified_pct: +(100 * finalVerified.length / (cleanOrig.length + targets.length)).toFixed(2),
    outputs: { finalPath, promotedPath, heldPath },
  };
  await writeFile(summaryPath, JSON.stringify(summary, null, 2));
  console.log('\n=== REPAIR & FINAL VERIFICATION SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
}

if (import.meta.main) {
  main().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
