import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip } from 'node:zlib';
import { OpenCode } from '@opencode/client';
import { z } from 'zod';
import { readConfig } from './config.mjs';
import {
  buildCandidateRetriever,
  loadCompleteProfiles,
  resolveIngredientV2,
} from './ingredientParserV2.mjs';

const DEFAULT_MODEL = 'models/deepseek-v4.1-flash';
const DEFAULT_INPUT = 'tools/india-pipeline/dist/curated/enrich_1831/curated_ready_plus_enriched__models_deepseek-v4.1-flash__p-67b498f2.jsonl.gz';
const DEFAULT_CONFIG = 'tools/india-pipeline/dist/original100-fallback/inputs.json';
const DEFAULT_OUT_DIR = 'tools/india-pipeline/dist/curated/nutrition_v2';

const SYSTEM_PROMPT = `You are an expert Indian & international culinary nutritionist mapping recipe ingredient names to verified IFCT 2017 (ifct:*) or USDA SR Legacy (fdc:*) or composite blend (reference:*) food profiles.

For EVERY item in the input array, choose the BEST matching profile_id from its provided "cands" list (or from the core fallback IDs listed below), and estimate realistic household gram weights when applicable.

CORE FALLBACK IDs (always valid even if not in cands):
- Oils/Fats: fdc:172336 (neutral vegetable oil), fdc:173412 (ghee), fdc:173430 (butter), fdc:171412 (coconut oil), fdc:172337 (mustard oil), fdc:171016 (sesame oil), fdc:171413 (olive oil)
- Flours/Grains: ifct:A019 (whole wheat atta), fdc:169761 (maida/all-purpose flour), fdc:174288 (besan/gram flour), fdc:169714 (rice flour), fdc:168933 (rava/semolina), fdc:168877 (raw white rice), fdc:168935 (cooked rice), ifct:A011 (poha), ifct:A012 (puffed rice), fdc:173904 (oats), fdc:169717 (sabudana), fdc:174925 (white bread)
- Dals/Legumes: ifct:B021 (toor dal), ifct:B010 (moong dal), ifct:B001 (chana dal), ifct:B003 (urad dal), ifct:B013 (masoor dal), ifct:B020 (rajma), fdc:173756 (dry chickpeas), fdc:173757 (cooked chickpeas), fdc:172421 (cooked lentils)
- Dairy/Sweeteners: ifct:L003 (paneer), ifct:L004 (khoya/mawa), fdc:172217 (whole milk), fdc:171284 (curd/yogurt), fdc:170859 (heavy cream), fdc:170845 (mozzarella/cheese), fdc:171275 (condensed milk), fdc:170172 (coconut milk), fdc:169655 (sugar), ifct:I001 (jaggery), fdc:169640 (honey)
- Veggies/Fruits/Nuts: fdc:170000 (onion), fdc:170457 (tomato), fdc:170460 (tomato puree), fdc:170026 (potato), fdc:170440 (boiled potato), fdc:170393 (carrot), fdc:168462 (spinach), fdc:170419 (green peas), fdc:170427 (capsicum), fdc:169230 (garlic), fdc:169231 (ginger), fdc:169395 (green chilli), fdc:169997 (coriander leaves), fdc:173475 (mint), ifct:G010 (curry leaves), fdc:170169 (fresh coconut), fdc:170170 (desiccated coconut), fdc:170162 (cashew), fdc:170567 (almond), fdc:172430 (peanut), ifct:E064 (tamarind pulp), fdc:167747 (lemon juice)
- Spices/Blends/Proteins: fdc:170923 (cumin), fdc:170922 (coriander spice), fdc:172231 (turmeric), fdc:170932 (red chilli powder), fdc:170929 (mustard seeds), ifct:G019 (asafoetida/hing), fdc:171324 (fenugreek), fdc:170919 (cardamom), fdc:171320 (cinnamon), fdc:171321 (cloves), fdc:170931 (black pepper), fdc:173468 (salt), reference:garamMasala (garam masala/curry spice blends), reference:chaatMasala (chaat masala), reference:sambarPowder (sambar/rasam/spice powder), reference:amchur (amchur/kokum/sour spice), reference:gingerGarlic (ginger-garlic paste), fdc:171287 (egg), fdc:171052 (chicken), fdc:175303 (mutton/goat), fdc:174210 (prawns), fdc:175176 (fish), fdc:168556 (ketchup/chilli/savory sauces), fdc:174277 (soy sauce), fdc:172237 (vinegar)

RULES:
1. NEVER invent a profile_id! ONLY output an ID from the item's "cands" list or the CORE FALLBACK IDs above.
2. Match preparation state accurately: raw vs cooked/boiled pulses/rice, fresh vs desiccated coconut, fresh herb leaves vs dry spice seeds, powder vs whole vegetable.
3. For Indian prepared mix-ins/condiments without an exact single entry:
   - e.g. "green chutney" -> fdc:169997 (coriander leaves) or fdc:173475 (mint)
   - e.g. "sev" / "boondi" / "papdi" / "bhujiya" -> fried besan snack (pick best fried chickpea/snack candidate or fdc:174288 if no snack cand)
   - e.g. "ginger green chilli paste" -> reference:gingerGarlic
   - e.g. "mixed vegetables" -> fdc:170393 (carrot) or a mixed-veg candidate if present
   - e.g. "makhana / lotus seeds / fox nuts" -> pick lotus seed candidate if present
   - e.g. "idli batter / dosa batter" -> pick cooked rice / fermented rice-lentil equivalent (fdc:168935)
   - e.g. "water", "ice", "food color", "silver varq", "banana leaf for wrapping", "charcoal for dhungar", "toothpicks", non-food or pure garnish noise -> set is_trace_or_water: true and profile_id: null.
4. Provide realistic household weights (numbers in grams, or null if not applicable):
   - grams_per_cup (240 ml cup), grams_per_tbsp (15 ml), grams_per_tsp (5 ml), grams_per_piece (1 unit/piece/slice/pod/ball as used in samples).
   - edible_factor: usually 1.0 (use 0.70–0.85 only if explicitly bone-in meat/whole unpeeled fruit with peel discarded).
   - confidence: 0.0 to 1.0 (use >=0.85 for solid matches, 0.65-0.84 for reasonable culinary proxies, <0.65 if genuinely ambiguous).

Output STRICT JSON ONLY with NO markdown fences and NO extra text:
{"mappings":[{"k":"<exact input k>","profile_id":"ifct:... or fdc:... or reference:... or null","is_trace_or_water":false,"grams_per_cup":150,"grams_per_tbsp":10,"grams_per_tsp":3,"grams_per_piece":null,"edible_factor":1.0,"confidence":0.92}]}`;

const PROMPT_HASH = createHash('sha256').update(SYSTEM_PROMPT).digest('hex').slice(0, 8);

const mappingItemSchema = z.object({
  k: z.string(),
  profile_id: z.string().nullable().optional().transform(v => (v && v.trim() ? v.trim() : null)),
  is_trace_or_water: z.boolean().optional().default(false),
  grams_per_cup: z.number().finite().positive().nullable().optional().catch(null),
  grams_per_tbsp: z.number().finite().positive().nullable().optional().catch(null),
  grams_per_tsp: z.number().finite().positive().nullable().optional().catch(null),
  grams_per_piece: z.number().finite().positive().nullable().optional().catch(null),
  edible_factor: z.number().finite().min(0.2).max(1.0).optional().catch(1.0).default(1.0),
  confidence: z.number().finite().min(0).max(1).optional().catch(0.8).default(0.8),
});

const batchSchema = z.object({
  mappings: z.array(mappingItemSchema),
});

function extractJsonObject(text) {
  const cleaned = String(text || '').replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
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

async function createOpenCodeMapper(model, workDir) {
  const password = randomBytes(24).toString('hex');
  const denyAll = [{ action: '*', resource: '*', effect: 'deny' }];
  const config = {
    permissions: denyAll,
    agents: {
      'india-ing-mapper': {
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
      const prompt = `Map these ${items.length} unique Indian recipe ingredient names and return ONLY {"mappings":[...]}.\n\n${JSON.stringify(items)}`;
      const options = { signal: AbortSignal.timeout(180000) };
      const session = await client.session.create(
        { location: { directory: workDir }, agent: 'india-ing-mapper', model: modelSelection, permissions: denyAll },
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

function clampVal(v, min, max) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v < min || v > max) return null;
  return +v.toFixed(2);
}

function sanitizeMapping(item, profiles) {
  let pid = item.profile_id;
  if (pid && !profiles.has(pid)) pid = null;
  return {
    k: item.k,
    profile_id: item.is_trace_or_water ? null : pid,
    is_trace_or_water: Boolean(item.is_trace_or_water),
    grams_per_cup: clampVal(item.grams_per_cup, 8, 420),
    grams_per_tbsp: clampVal(item.grams_per_tbsp, 0.5, 40),
    grams_per_tsp: clampVal(item.grams_per_tsp, 0.1, 15),
    grams_per_piece: clampVal(item.grams_per_piece, 0.05, 1500),
    edible_factor: clampVal(item.edible_factor, 0.25, 1.0) ?? 1.0,
    confidence: clampVal(item.confidence, 0, 1) ?? 0.8,
  };
}

async function collectUnresolved(inputPath, ctx, seedDict = null) {
  const rl = createInterface({ input: createReadStream(inputPath).pipe(createGunzip()), crlfDelay: Infinity });
  const missing = new Map();
  let dishes = 0;
  for await (const line of rl) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    dishes++;
    for (const raw of (r.ingredients || [])) {
      const res = resolveIngredientV2(raw, ctx, seedDict, { cuisine: r.cuisine });
      if (res.issue === 'profile_missing' && res.normName) {
        let rec = missing.get(res.normName);
        if (!rec) {
          rec = { k: res.normName, count: 0, samples: [], units: new Set() };
          missing.set(res.normName, rec);
        }
        rec.count++;
        if (rec.samples.length < 3 && !rec.samples.includes(raw)) rec.samples.push(raw.slice(0, 90));
        if (res.unit) rec.units.add(res.unit);
      }
    }
  }
  const items = [...missing.values()].sort((a, b) => b.count - a.count);
  return { dishes, items };
}

function buildPayloadItem(rec, retrieve) {
  const cands = retrieve(rec.k, 10).map(c => `${c.id}|${c.name.slice(0, 55)}(${c.kcal}k)`);
  return {
    k: rec.k,
    n: rec.count,
    u: [...rec.units].slice(0, 4),
    s: rec.samples.slice(0, 2),
    cands,
  };
}

async function evaluateCoverage(inputPath, ctx, dictMap) {
  const rl = createInterface({ input: createReadStream(inputPath).pipe(createGunzip()), crlfDelay: Infinity });
  let dishes = 0, totalLines = 0, ignored = 0, cookingMedium = 0, resolved = 0;
  let dish100 = 0, dish85 = 0;
  const issues = new Map();
  for await (const line of rl) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    dishes++;
    let act = 0, resCnt = 0;
    for (const raw of (r.ingredients || [])) {
      totalLines++;
      const res = resolveIngredientV2(raw, ctx, dictMap);
      if (res.ignored) { ignored++; continue; }
      if (res.cookingMedium) { cookingMedium++; continue; }
      act++;
      if (res.id && !res.issue) { resolved++; resCnt++; }
      else issues.set(res.issue, (issues.get(res.issue) || 0) + 1);
    }
    if (act > 0) {
      if (resCnt === act) dish100++;
      if (resCnt / act >= 0.85) dish85++;
    }
  }
  const activeLines = totalLines - ignored - cookingMedium;
  return {
    dishes, totalLines, ignored, cookingMedium, activeLines, resolved,
    activeResolutionPct: +(100 * resolved / activeLines).toFixed(2),
    dish100Pct: +(100 * dish100 / dishes).toFixed(2),
    dish85PlusPct: +(100 * dish85 / dishes).toFixed(2),
    issues: Object.fromEntries(issues),
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      input: { type: 'string', default: DEFAULT_INPUT },
      config: { type: 'string', default: DEFAULT_CONFIG },
      outDir: { type: 'string', default: DEFAULT_OUT_DIR },
      seedDict: { type: 'string', default: '' },
      model: { type: 'string', default: DEFAULT_MODEL },
      minCount: { type: 'string', default: '2' },
      batchSize: { type: 'string', default: '25' },
      concurrency: { type: 'string', default: '20' },
      validate: { type: 'boolean', default: false },
    },
  });

  const model = values.model;
  const minCount = Number(values.minCount);
  const batchSize = Number(values.batchSize);
  const concurrency = Number(values.concurrency);
  const outDir = resolve(values.outDir);
  await mkdir(outDir, { recursive: true });

  console.log(`Loading IFCT 2017 + USDA SR Legacy complete profiles...`);
  const { config } = await readConfig(values.config);
  const ctx = await loadCompleteProfiles(config);
  const retrieve = buildCandidateRetriever(ctx.profiles);

  // Load optional comma-separated seed dictionaries so we never re-map already mapped ingredients
  const seedDict = new Map();
  if (values.seedDict) {
    for (const p of values.seedDict.split(',').map(s => s.trim()).filter(Boolean)) {
      const rp = resolve(p);
      if (!existsSync(rp)) continue;
      const raw = JSON.parse(await readFile(rp, 'utf8'));
      const target = raw.dictionary_path ? JSON.parse(await readFile(raw.dictionary_path, 'utf8')) : raw;
      for (const [k, v] of Object.entries(target.entries || {})) seedDict.set(k, v);
    }
    console.log(`Seeded ${seedDict.size} existing dictionary mappings.`);
  }

  console.log(`Loaded ${ctx.profiles.size} profiles. Collecting unresolved names from ${values.input}...`);

  const { dishes, items: allMissing } = await collectUnresolved(resolve(values.input), ctx, seedDict);
  const targets = allMissing.filter(it => it.count >= minCount);
  console.log(`Scanned ${dishes} dishes: ${allMissing.length} unique missing names; ${targets.length} with count >= ${minCount} (${targets.reduce((s, x) => s + x.count, 0)} occurrences).`);

  const slug = model.replace(/[^a-z0-9._-]+/gi, '_');
  const ckptPath = join(outDir, `ingredient_map_ckpt__${slug}__p-${PROMPT_HASH}.jsonl`);
  const dictPath = join(outDir, `ingredient_dictionary__${slug}__p-${PROMPT_HASH}.json`);

  const mapper = await createOpenCodeMapper(model, process.cwd());
  try {
    if (values.validate) {
      const sampleTargets = targets.slice(0, 20);
      const payload = sampleTargets.map(r => buildPayloadItem(r, retrieve));
      const t0 = Date.now();
      const res = await mapper.askBatch(payload);
      const dt = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(`\n=== VALIDATION BATCH (${sampleTargets.length} items, ${dt}s) ===`);
      let validIds = 0;
      for (const m of res.mappings) {
        const clean = sanitizeMapping(m, ctx.profiles);
        const p = clean.profile_id ? ctx.profiles.get(clean.profile_id) : null;
        if (p || clean.is_trace_or_water) validIds++;
        console.log(
          `  ${clean.k.padEnd(28)} -> ${(clean.is_trace_or_water ? '[TRACE/WATER]' : (clean.profile_id || '[NULL]')).padEnd(22)} | ${(p?.name || '').slice(0, 36).padEnd(36)} | cup=${clean.grams_per_cup ?? '-'} tbsp=${clean.grams_per_tbsp ?? '-'} pc=${clean.grams_per_piece ?? '-'} conf=${clean.confidence}`
        );
      }
      console.log(`Valid mappings: ${validIds}/${sampleTargets.length} (returned ${res.mappings.length})`);
      return;
    }

    // Load checkpoint
    const mapped = new Map();
    if (existsSync(ckptPath)) {
      const lines = (await readFile(ckptPath, 'utf8')).split(/\r?\n/);
      for (const l of lines) {
        if (!l.trim()) continue;
        try {
          const obj = JSON.parse(l);
          if (obj.k) mapped.set(obj.k, obj);
        } catch {}
      }
      console.log(`Resumed ${mapped.size} mapped ingredients from ${ckptPath}`);
    }

    const todo = targets.filter(it => !mapped.has(it.k));
    console.log(`Remaining to map: ${todo.length} unique names (${Math.ceil(todo.length / batchSize)} batches of ${batchSize}, concurrency ${concurrency})`);

    if (todo.length > 0) {
      const batches = [];
      for (let i = 0; i < todo.length; i += batchSize) {
        batches.push(todo.slice(i, i + batchSize));
      }

      let doneBatches = 0;
      let doneItems = 0;
      let errBatches = 0;
      let invalidIds = 0;
      const t0 = Date.now();
      let nextIdx = 0;

      const worker = async () => {
        while (true) {
          const idx = nextIdx++;
          if (idx >= batches.length) break;
          const batch = batches[idx];
          const payload = batch.map(r => buildPayloadItem(r, retrieve));
          let res = null;
          for (let attempt = 1; attempt <= 2; attempt++) {
            try {
              res = await mapper.askBatch(payload);
              break;
            } catch (err) {
              if (attempt === 2) {
                errBatches++;
                console.error(`  [batch ${idx} failed] ${err.message}`);
              } else {
                await new Promise(r => setTimeout(r, 1500));
              }
            }
          }
          if (res?.mappings?.length) {
            const batchKeys = new Set(batch.map(b => b.k));
            const linesOut = [];
            for (const m of res.mappings) {
              if (!batchKeys.has(m.k)) continue;
              if (m.profile_id && !ctx.profiles.has(m.profile_id)) invalidIds++;
              const clean = sanitizeMapping(m, ctx.profiles);
              mapped.set(clean.k, clean);
              linesOut.push(JSON.stringify(clean));
              doneItems++;
            }
            if (linesOut.length) {
              await appendFile(ckptPath, linesOut.join('\n') + '\n');
            }
          }
          doneBatches++;
          if (doneBatches % 20 === 0 || doneBatches === batches.length) {
            const dt = (Date.now() - t0) / 1000;
            const rate = doneItems / Math.max(dt, 0.1);
            const eta = (todo.length - doneItems) / Math.max(rate, 0.1);
            console.log(`  Progress: ${doneBatches}/${batches.length} batches | ${doneItems}/${todo.length} items | ${rate.toFixed(1)} items/s | ETA ${Math.round(eta)}s | errs=${errBatches} invalidIds=${invalidIds}`);
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
    }

    // Write final dictionary JSON (merging seedDict + newly mapped entries)
    const mergedFinal = new Map([...seedDict, ...mapped]);
    const dictObj = {};
    let validMapped = 0, traceWater = 0, unmapped = 0;
    for (const [k, v] of mergedFinal) {
      dictObj[k] = v;
      if (v.is_trace_or_water) traceWater++;
      else if (v.profile_id) validMapped++;
      else unmapped++;
    }
    await writeFile(dictPath, JSON.stringify({
      meta: {
        model,
        prompt_hash: PROMPT_HASH,
        min_count: minCount,
        total_entries: mergedFinal.size,
        newly_mapped: mapped.size,
        seeded_entries: seedDict.size,
        valid_mapped: validMapped,
        trace_or_water: traceWater,
        unmapped,
        created_at: new Date().toISOString(),
      },
      entries: dictObj,
    }, null, 2));
    // Also write canonical latest pointer
    await writeFile(join(outDir, 'ingredient_dictionary_latest.json'), JSON.stringify({
      dictionary_path: dictPath,
      model,
      prompt_hash: PROMPT_HASH,
      total_entries: mergedFinal.size,
      valid_mapped: validMapped,
      trace_or_water: traceWater,
      unmapped,
    }, null, 2));

    console.log(`\nSaved dictionary -> ${dictPath}`);
    console.log({ total_entries: mergedFinal.size, newly_mapped: mapped.size, validMapped, traceWater, unmapped });

    console.log(`\nEvaluating updated coverage across all ${dishes} dishes...`);
    const cov = await evaluateCoverage(resolve(values.input), ctx, mergedFinal);
    console.log('UPDATED COVERAGE:', cov);
  } finally {
    mapper.close();
  }
}

if (import.meta.main) {
  main().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
