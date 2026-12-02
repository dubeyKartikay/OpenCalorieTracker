import { lstat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readConfig } from './config.mjs';
import { DEFAULT_MODEL } from './opencode.mjs';
import { runPipeline } from './pipeline.mjs';

const help = `
Usage: node src/cli.mjs --config inputs.json --out dist/pilot [options]

  --limit 100|all     Number of distinct dish names to sample (default 100)
  --sample-offset N  Skip N names in the balanced sample order (default 0)
  --cache DIR        RecipeDB and OpenCode cache (defaults to .cache beside output)
  --fetch-recipedb   Fetch uncached details for sampled RecipeDB recipes
  --deepseek         Propose ambiguous ingredient matches via configured OpenCode
  --model ID         OpenCode model (default ${DEFAULT_MODEL})
  --proposal-limit N Maximum unique matching tasks per run (default 48)
`;

function positiveInteger(value, label) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return Number(value);
}

async function main() {
  const { values } = parseArgs({ options: {
    config: { type: 'string' }, out: { type: 'string' }, cache: { type: 'string' },
    limit: { type: 'string', default: '100' }, 'sample-offset': { type: 'string' },
    'proposal-limit': { type: 'string', default: '48' },
    'fetch-recipedb': { type: 'boolean' }, deepseek: { type: 'boolean' }, model: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log(help.trim());
    return;
  }
  if (!values.config || !values.out) throw new Error(help.trim());
  const limit = values.limit === 'all' ? Infinity : positiveInteger(values.limit, '--limit');
  const offset = values['sample-offset'] === undefined || values['sample-offset'] === '0'
    ? 0 : positiveInteger(values['sample-offset'], '--sample-offset');
  if (offset && limit === Infinity) throw new Error('--sample-offset requires a finite --limit');
  if (values['fetch-recipedb'] && limit > 100) {
    throw new Error('Use a local RecipeDB snapshot for builds over 100 dish names');
  }
  const output = resolve(values.out);
  try {
    await lstat(output);
    throw new Error(`Output already exists: ${output}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const { config, reviews } = await readConfig(resolve(values.config));
  const result = await runPipeline(config, reviews, {
    output, limit, offset, cache: resolve(values.cache ?? resolve(dirname(output), '.cache')),
    fetchRecipeDb: values['fetch-recipedb'], deepseek: values.deepseek,
    model: values.model, proposalLimit: positiveInteger(values['proposal-limit'], '--proposal-limit'),
  });
  console.log(JSON.stringify({ output, ...result }, null, 2));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
