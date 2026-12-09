import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { crawl } from './crawl.mjs';
import { brandSummary, openDb } from './db.mjs';
import { writeExports } from './report.mjs';

const help = `
Usage:
  node src/cli.mjs crawl --out dist/run1 [options]

Options:
  --brand all|id,id       Brands to crawl (default all)
  --brands FILE           Brand seed file (default brands.seed.json)
  --max-pages N           Maximum pages per brand (default 4)
  --delay MS              Minimum delay between requests per host (default 2500)
  --timeout MS            Request timeout (default 30000)
  --retries N             Retry count for 429/5xx (default 2)
  --refresh               Ignore the on-disk cache
  --ignore-robots         Do not consult robots.txt
  --engine auto|http|browser  Fetch strategy (default auto)
  --browser auto|chrome|edge|chromium  Browser for the fallback engine
  --proxy URL             Single HTTP proxy
  --proxy-file FILE        One proxy URL per line
  --warmup                Fetch the host root once to seed cookies
  --no-jitter             Disable request-delay jitter
  --identify              Send the X-Research-Project header
  --out DIR               Output directory (required)
`;

function positiveInteger(value, label) {
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new Error(`${label} must be a positive integer`);
  return Number(value);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      brand: { type: 'string', default: 'all' },
      brands: { type: 'string', default: 'brands.seed.json' },
      'max-pages': { type: 'string', default: '4' },
      delay: { type: 'string', default: '2500' },
      timeout: { type: 'string', default: '30000' },
      retries: { type: 'string', default: '2' },
      refresh: { type: 'boolean' },
      'ignore-robots': { type: 'boolean' },
      engine: { type: 'string', default: 'auto' },
      browser: { type: 'string', default: 'auto' },
      proxy: { type: 'string' },
      'proxy-file': { type: 'string' },
      warmup: { type: 'boolean' },
      'no-jitter': { type: 'boolean' },
      identify: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !['crawl', 'report'].includes(positionals[0])) {
    console.log(help.trim());
    return;
  }
  if (!values.out) throw new Error('--out is required');

  if (positionals[0] === 'report') {
    const outDir = resolve(values.out);
    const db = openDb(resolve(outDir, 'restaurant-scrape.sqlite'));
    const run = db.prepare('SELECT MAX(id) AS id FROM runs').get();
    if (!run?.id) throw new Error('No runs in this database');
    const summary = brandSummary(db, run.id);
    await writeExports({ db, runId: run.id, outDir, summary });
    db.close();
    console.log(JSON.stringify({ runId: run.id, brands: summary.length, outDir }, null, 2));
    return;
  }

  if (!['auto', 'http', 'browser'].includes(values.engine)) throw new Error('--engine must be auto, http or browser');
  if (!['auto', 'chrome', 'edge', 'chromium'].includes(values.browser)) {
    throw new Error('--browser must be auto, chrome, edge or chromium');
  }

  const result = await crawl({
    brandsPath: resolve(values.brands),
    outDir: resolve(values.out),
    brandFilter: values.brand,
    maxPagesPerBrand: positiveInteger(values['max-pages'], '--max-pages'),
    delayMs: positiveInteger(values.delay, '--delay'),
    timeoutMs: positiveInteger(values.timeout, '--timeout'),
    retries: positiveInteger(values.retries, '--retries') - 1,
    refresh: values.refresh,
    respectRobots: !values['ignore-robots'],
    engine: values.engine,
    browserName: values.browser,
    proxy: values.proxy ?? null,
    proxyFile: values['proxy-file'] ?? null,
    warmup: Boolean(values.warmup),
    jitter: !values['no-jitter'],
    identify: Boolean(values.identify),
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch(error => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});
