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

async function writeJsonl(filePath, rows) {
  await mkdir(dirname(filePath), { recursive: true });
  await new Promise((res, rej) => {
    const out = createWriteStream(filePath);
    out.on('finish', res);
    out.on('error', rej);
    for (const r of rows) out.write(`${JSON.stringify(r)}\n`);
    out.end();
  });
}

function runNode(args) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit', windowsHide: true });
    child.on('error', rej);
    child.on('exit', code => res(code ?? 1));
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      screened: { type: 'string', default: 'tools/world-pipeline/dist/world_stage1b_screened.jsonl.gz' },
      checkpoint: { type: 'string', default: 'tools/world-pipeline/dist/world_stage2_checkpoint.jsonl' },
      patch: { type: 'string' },
      out: { type: 'string', default: 'tools/world-pipeline/dist/world_stage2_verified.jsonl.gz' },
      packs: { type: 'string', default: 'tools/world-pipeline/dist/world-packs' },
      backup: { type: 'string', default: '' },
    },
  });

  if (!values.patch) throw new Error('Required: --patch <reconvert_ckpt.jsonl>');
  const ckptPath = resolve(values.checkpoint);
  const patchPath = resolve(values.patch);
  const outPath = resolve(values.out);
  const packsDir = resolve(values.packs);

  if (!existsSync(patchPath)) throw new Error(`Patch file not found: ${patchPath}`);

  if (values.backup) {
    const backupPath = resolve(values.backup);
    await mkdir(dirname(backupPath), { recursive: true });
    if (!existsSync(backupPath)) {
      await copyFile(ckptPath, backupPath);
      console.log(`Backed up original checkpoint to ${backupPath}`);
    }
  }

  const screened = await readJsonlAny(resolve(values.screened));
  const merged = new Map();

  for (const rec of await readJsonlAny(ckptPath)) {
    if (rec.rep_id && rec.status !== 'transient_error') merged.set(rec.rep_id, rec);
  }
  const beforeSize = merged.size;

  let patchedCount = 0;
  let patchedVerified = 0;
  let patchedRejected = 0;
  let patchedDropped = 0;
  for (const rec of await readJsonlAny(patchPath)) {
    if (!rec.rep_id || rec.status === 'transient_error') continue;
    merged.set(rec.rep_id, rec);
    patchedCount++;
    if (rec.status === 'verified') patchedVerified++;
    else if (rec.status === 'rejected') patchedRejected++;
    else patchedDropped++;
  }

  console.log(`Merged ${patchedCount} reconverted records (verified=${patchedVerified}, rejected=${patchedRejected}, dropped=${patchedDropped}) into checkpoint (${beforeSize} -> ${merged.size} unique rep_ids).`);

  // Write clean deduplicated checkpoint in canonical screened order
  const orderedAll = [];
  const verifiedRows = [];
  const rejectedRows = [];
  const droppedRows = [];
  const archRatios = [];

  for (const r of screened) {
    const rec = merged.get(r.rep_id);
    if (!rec) continue;
    orderedAll.push(rec);
    if (rec.status === 'verified') {
      verifiedRows.push(rec);
      if (rec.archive_kcal > 20 && rec.archive_servings && Math.abs(rec.archive_servings - rec.servings) <= 0.5) {
        archRatios.push(Math.abs(rec.per_serving.kcal - rec.archive_kcal) / rec.archive_kcal);
      }
    } else if (rec.status === 'rejected') {
      rejectedRows.push(rec);
    } else {
      droppedRows.push(rec);
    }
  }

  if (orderedAll.length !== screened.length) {
    throw new Error(`Safety abort: orderedAll (${orderedAll.length}) !== screened (${screened.length})`);
  }

  const tmpCkpt = `${ckptPath}.merged.tmp`;
  await writeJsonl(tmpCkpt, orderedAll);
  await copyFile(tmpCkpt, ckptPath);

  await writeJsonlGz(outPath, verifiedRows);
  archRatios.sort((a, b) => a - b);
  const medianArchDiffPct = archRatios.length
    ? Math.round(archRatios[Math.floor(archRatios.length / 2)] * 1000) / 10
    : null;

  const summaryPath = outPath.replace(/\.jsonl\.gz$/, '_summary.json');
  const summary = {
    input: screened.length,
    verified: verifiedRows.length,
    rejected: rejectedRows.length,
    unverified_dropped: droppedRows.length,
    verified_rate_pct: Math.round((verifiedRows.length / Math.max(1, screened.length)) * 1000) / 10,
    archive_matched_count: archRatios.length,
    median_archive_kcal_diff_pct: medianArchDiffPct,
    last_patch: patchPath,
    last_patch_count: patchedCount,
  };
  await writeFile(summaryPath, JSON.stringify(summary, null, 2));
  console.log('Updated verified catalog:', JSON.stringify(summary, null, 2));

  console.log('\nRebuilding all 75 .octpack.sqlite packs via Stage 3...');
  const code = await runNode([
    resolve('tools/world-pipeline/src/buildAndAuditWorldPacks.mjs'),
    '--catalog', outPath,
    '--outDir', packsDir,
  ]);
  if (code !== 0) throw new Error(`Stage 3 pack rebuild failed with exit code ${code}`);
  console.log('Merge + Stage 3 pack rebuild COMPLETE!');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
