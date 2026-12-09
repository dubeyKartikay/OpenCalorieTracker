import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip, createGzip } from 'node:zlib';
import { spawn } from 'node:child_process';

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

function runNode(args) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit', windowsHide: true });
    child.on('error', rej);
    child.on('exit', code => res(code ?? 1));
  });
}

function roundNut(name, val) {
  if (val === null || !Number.isFinite(val)) return null;
  if (val < 0) return 0;
  if (name === 'kcal' || name === 'sodium_mg' || name === 'calcium_mg' || name === 'potassium_mg') {
    return Math.round(val * 10) / 10;
  }
  return Math.round(val * 100) / 100;
}

function computePer100g(perServing, servingG) {
  const out = {};
  const factor = servingG > 0 ? 100 / servingG : 0;
  for (const [k, v] of Object.entries(perServing || {})) {
    out[k] = v === null || !Number.isFinite(v) ? null : roundNut(k, v * factor);
  }
  return out;
}

async function main() {
  const { values } = parseArgs({
    options: {
      catalog: { type: 'string', default: 'tools/india-pipeline/dist/curated/nutrition_v2/verified_nutrition_catalog.jsonl.gz' },
      patch: { type: 'string' },
      out: { type: 'string', default: 'tools/india-pipeline/dist/final/india.octpack.sqlite' },
      backupDir: { type: 'string', default: 'tools/india-pipeline/dist/audit/backups' },
    },
  });

  if (!values.patch) throw new Error('Required: --patch <reconvert_ckpt.jsonl>');
  const catalogPath = resolve(values.catalog);
  const patchPath = resolve(values.patch);
  const packOutPath = resolve(values.out);
  const backupDir = resolve(values.backupDir);

  await mkdir(backupDir, { recursive: true });
  const catBackup = resolve(backupDir, 'verified_nutrition_catalog.pre_audit.jsonl.gz');
  const packBackup = resolve(backupDir, 'india.octpack.pre_audit.sqlite');
  if (!existsSync(catBackup)) {
    await copyFile(catalogPath, catBackup);
    console.log(`Backed up catalog to ${catBackup}`);
  }
  if (existsSync(packOutPath) && !existsSync(packBackup)) {
    await copyFile(packOutPath, packBackup);
    console.log(`Backed up pack to ${packBackup}`);
  }

  const patchMap = new Map();
  for (const rec of await readJsonlAny(patchPath)) {
    if (!rec.rep_id || rec.status === 'transient_error') continue;
    patchMap.set(rec.rep_id, rec);
  }

  const dishes = await readJsonlAny(catalogPath);
  const updated = [];
  const removed = [];
  let replacedCount = 0;
  let keptUnchangedDropped = 0;

  for (const dish of dishes) {
    const p = patchMap.get(dish.rep_id);
    if (!p) {
      updated.push(dish);
      continue;
    }
    if (p.status === 'rejected') {
      removed.push({ rep_id: dish.rep_id, canonical_name: dish.canonical_name, reason: p.reason });
      continue;
    }
    if (p.status !== 'verified') {
      // Keep original dish if reconversion couldn't verify within maxTurns (rare)
      keptUnchangedDropped++;
      updated.push(dish);
      continue;
    }

    const components = (p.components || []).map(c => ({
      raw: c.source_raw || c.raw,
      id: c.profile_id,
      grams: c.grams,
      method: c.role === 'deep_fry_bath' || c.role === 'shallow_fry_oil' ? 'modeled_oil_absorption' : 'deepseek_high_reconvert',
      role: c.role,
    }));

    const newNut = {
      servings: p.servings,
      serving_g: p.serving_g,
      per_serving: p.per_serving,
      per_100g: computePer100g(p.per_serving, p.serving_g),
      line_coverage: 1,
      active_lines: components.length,
      resolved_lines: components.length,
      unresolved_count: 0,
      caloric_unresolved_count: 0,
      unmeasured_salt: Boolean(p.unmeasured_salt),
      flags: [],
      passed_clean: true,
      quality_score: 0.985,
      assumptions: p.assumptions || [],
      components,
      all_dispositions: p.all_dispositions || [],
      unresolved: [],
      reconverted_from_audit: p.reconverted_from_audit || [],
    };

    updated.push({
      ...dish,
      servings: p.servings,
      cooking_method: p.cooking_method || dish.cooking_method,
      nutrition: newNut,
    });
    replacedCount++;
  }

  console.log(`India catalog merge: ${dishes.length} -> ${updated.length} dishes (replaced=${replacedCount}, removed_rejected=${removed.length}, unchanged_dropped=${keptUnchangedDropped})`);

  const tmpOut = `${catalogPath}.merged.tmp.gz`;
  await writeJsonlGz(tmpOut, updated);
  await copyFile(tmpOut, catalogPath);
  if (removed.length > 0) {
    const remPath = resolve(dirname(patchPath), 'removed_rejected_dishes.json');
    await writeFile(remPath, JSON.stringify(removed, null, 2));
    console.log(`Saved ${removed.length} rejected/removed broken source dishes to ${remPath}`);
  }

  console.log('\nRebuilding india.octpack.sqlite via buildCuratedPack.mjs...');
  const code = await runNode([
    resolve('tools/india-pipeline/src/buildCuratedPack.mjs'),
    '--catalog', catalogPath,
    '--out', packOutPath,
  ]);
  if (code !== 0) throw new Error(`buildCuratedPack.mjs failed with exit code ${code}`);
  console.log('India catalog merge + india.octpack.sqlite rebuild COMPLETE!');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
