import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const sleep = ms => new Promise(r => setTimeout(r, ms));

function runNode(args) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit', windowsHide: true });
    child.on('error', rej);
    child.on('exit', code => res(code ?? 1));
  });
}

async function runWithAutoResume(label, args, maxRestarts = 250) {
  for (let attempt = 1; attempt <= maxRestarts; attempt++) {
    console.log(`\n=== [${label}] Attempt ${attempt}/${maxRestarts} (${new Date().toISOString()}) ===`);
    const code = await runNode(args);
    if (code === 0) {
      console.log(`=== [${label}] COMPLETED CLEANLY ===`);
      return;
    }
    // Exit code 3 = scattered transient skips (not a rate-limit circuit trip) -> retry quickly in 5s.
    // Exit code 2 = rate-limit/circuit-breaker trip -> sleep 15m so quotas recover cleanly.
    const cooldownSec = code === 3 ? 5 : code === 2 ? 900 : Math.min(600, 60 * attempt);
    const waitLabel = cooldownSec < 60 ? `${cooldownSec}s` : `${Math.round(cooldownSec / 60)}m`;
    console.warn(`=== [${label}] Exited with code ${code}. Sleeping ${waitLabel} before resuming from checkpoint... ===`);
    await sleep(cooldownSec * 1000);
  }
  throw new Error(`${label} did not finish after ${maxRestarts} resume attempts.`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      clusters: { type: 'string', default: 'tools/world-pipeline/dist/world_stage1_clusters.jsonl.gz' },
      'screen-batch': { type: 'string', default: '20' },
      'screen-concurrency': { type: 'string', default: '12' },
      'agent-concurrency': { type: 'string', default: '12' },
      'agent-batch-size': { type: 'string', default: '3' },
      'max-turns': { type: 'string', default: '7' },
      effort: { type: 'string', default: 'high' },
    },
  });

  const clustersPath = resolve(values.clusters);
  if (!existsSync(clustersPath)) {
    throw new Error(`Stage 1A output not found: ${clustersPath}`);
  }

  const screenedPath = resolve('tools/world-pipeline/dist/world_stage1b_screened.jsonl.gz');
  const screenedFpPath = `${screenedPath}.input.json`;
  const screenCkpt = resolve('tools/world-pipeline/dist/world_stage1b_checkpoint.jsonl');
  const verifiedPath = resolve('tools/world-pipeline/dist/world_stage2_verified.jsonl.gz');
  const agentCkpt = resolve('tools/world-pipeline/dist/world_stage2_checkpoint.jsonl');
  const packsDir = resolve('tools/world-pipeline/dist/world-packs');

  const inputStat = statSync(clustersPath);
  const inputFingerprint = JSON.stringify({ path: clustersPath, size: inputStat.size, mtimeMs: Math.trunc(inputStat.mtimeMs) });
  const existingFingerprint = existsSync(screenedFpPath) ? readFileSync(screenedFpPath, 'utf8').trim() : null;

  // Stage 1B — Screener (skip only if output exists and matches the same input file fingerprint)
  if (existsSync(screenedPath) && existingFingerprint === inputFingerprint) {
    console.log(`\n=== [Stage 1B Screener] Already complete (${screenedPath}) — skipping to Stage 2 ===`);
  } else {
    await runWithAutoResume('Stage 1B Screener', [
      resolve('tools/world-pipeline/src/screenWorldDishes.mjs'),
      '--input', clustersPath,
      '--out', screenedPath,
      '--checkpoint', screenCkpt,
      '--batch-size', values['screen-batch'],
      '--concurrency', values['screen-concurrency'],
    ]);
    writeFileSync(screenedFpPath, `${inputFingerprint}\n`, 'utf8');
  }

  // Stage 2 — Batched Fast-Path + Multi-Turn DeepSeek Agent (checkpointed + auto-resume)
  await runWithAutoResume('Stage 2 DeepSeek Agent', [
    resolve('tools/world-pipeline/src/agentConvertToOctpack.mjs'),
    '--input', screenedPath,
    '--out', verifiedPath,
    '--checkpoint', agentCkpt,
    '--concurrency', values['agent-concurrency'],
    '--batch-size', values['agent-batch-size'],
    '--max-turns', values['max-turns'],
    '--effort', values.effort,
  ]);

  // Stage 3 — Build & Validate Per-Cuisine .octpack.sqlite Packs
  console.log('\n=== [Stage 3 Pack Builder & Physics Gate] ===');
  const code = await runNode([
    resolve('tools/world-pipeline/src/buildAndAuditWorldPacks.mjs'),
    '--catalog', verifiedPath,
    '--outDir', packsDir,
  ]);
  if (code !== 0) {
    throw new Error(`Stage 3 failed with exit code ${code}`);
  }
  console.log('\n=== FULL WORLD PIPELINE COMPLETE ===');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
