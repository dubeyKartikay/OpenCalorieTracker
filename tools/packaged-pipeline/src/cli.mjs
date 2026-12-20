import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildPackagedPack, DEFAULT_PACKAGED_VERSION } from './build.mjs';
import {
  DEFAULT_OFF_CSV_URL,
  DEFAULT_OFF_PARQUET_URL,
  extractFromCsv,
  extractFromParquet,
} from './extract.mjs';

function usage() {
  return `Usage:
  node src/cli.mjs extract [--csv <path-or-url> | --parquet <path-or-url> | --remote] [--out dist/candidates.jsonl.gz] [--min-global-scans 3] [--min-regional-scans 1] [--max-rows N]
  node src/cli.mjs build --input <candidates.jsonl.gz> [--out ../../dist/broad-packs/everyday-packaged.octpack.sqlite] [--report dist/report.json] [--limit 100000] [--version ${DEFAULT_PACKAGED_VERSION}]
  node src/cli.mjs run [--csv <path-or-url> | --parquet <path-or-url> | --remote] [--cache dist/candidates.jsonl.gz] [--refresh] [--out ../../dist/broad-packs/everyday-packaged.octpack.sqlite] [--report dist/report.json] [--limit 100000] [--version ${DEFAULT_PACKAGED_VERSION}]`;
}

function intOption(raw, fallback) {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Expected non-negative integer, got: ${raw}`);
  return n;
}

function resolveSource(raw) {
  return /^https?:\/\//i.test(raw) ? raw : resolve(raw);
}

async function runExtraction(values, outPath) {
  const minGlobalScans = intOption(values['min-global-scans'], 3);
  const minRegionalScans = intOption(values['min-regional-scans'], 1);
  const maxRows = values['max-rows'] ? intOption(values['max-rows'], null) : null;

  if (values.parquet) {
    return extractFromParquet({
      parquetSource: resolveSource(values.parquet),
      outPath,
      minGlobalScans,
      minRegionalScans,
      maxRows,
    });
  }

  const csvSource = values.csv ? resolveSource(values.csv) : DEFAULT_OFF_CSV_URL;
  return extractFromCsv({
    csvSource,
    outPath,
    minGlobalScans,
    minRegionalScans,
    maxRows,
  });
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }

  const { values } = parseArgs({
    args: rest,
    options: {
      csv: { type: 'string' },
      parquet: { type: 'string' },
      remote: { type: 'boolean', default: false },
      input: { type: 'string' },
      cache: { type: 'string', default: 'dist/candidates.jsonl.gz' },
      refresh: { type: 'boolean', default: false },
      out: { type: 'string' },
      report: { type: 'string', default: 'dist/everyday-packaged.report.json' },
      limit: { type: 'string', default: '100000' },
      version: { type: 'string', default: DEFAULT_PACKAGED_VERSION },
      'min-global-scans': { type: 'string', default: '3' },
      'min-regional-scans': { type: 'string', default: '1' },
      'max-rows': { type: 'string' },
    },
  });

  if (command === 'extract') {
    const outPath = resolve(values.out ?? 'dist/candidates.jsonl.gz');
    const summary = await runExtraction(values, outPath);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (command === 'build') {
    if (!values.input) throw new Error('build requires --input <path-to-jsonl-or-jsonl.gz>');
    const report = await buildPackagedPack({
      inputPath: resolve(values.input),
      outPath: resolve(values.out ?? '../../dist/broad-packs/everyday-packaged.octpack.sqlite'),
      reportPath: resolve(values.report),
      limit: intOption(values.limit, 100_000),
      version: values.version,
    });
    console.log(JSON.stringify({
      pack_id: report.pack_id,
      output: report.output,
      size_mb: report.size_mb,
      counts: report.counts,
      stratum_counts: report.stratum_counts,
    }, null, 2));
    return;
  }

  if (command === 'run') {
    const cachePath = resolve(values.cache);
    const shouldExtract = values.refresh || !existsSync(cachePath);
    if (shouldExtract) {
      await runExtraction(values, cachePath);
    } else {
      console.error(`Reusing cached candidates: ${cachePath} (pass --refresh to re-extract)`);
    }

    const report = await buildPackagedPack({
      inputPath: cachePath,
      outPath: resolve(values.out ?? '../../dist/broad-packs/everyday-packaged.octpack.sqlite'),
      reportPath: resolve(values.report),
      limit: intOption(values.limit, 100_000),
      version: values.version,
    });
    console.log(JSON.stringify({
      pack_id: report.pack_id,
      output: report.output,
      size_mb: report.size_mb,
      counts: report.counts,
      stratum_counts: report.stratum_counts,
    }, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}\n\n${usage()}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
