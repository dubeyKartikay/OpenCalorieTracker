import { parseArgs } from 'node:util';
import {
  buildReleaseBundle,
  DEFAULT_CATALOG_FILENAME,
  loadReleaseConfig,
  resolvePackSpecsFromConfig,
  specsFromInputPaths,
} from './index.mjs';

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      out: { type: 'string', default: 'dist/pack-release' },
      'base-url': { type: 'string' },
      mirror: { type: 'string', multiple: true, default: [] },
      'catalog-file': { type: 'string', default: DEFAULT_CATALOG_FILENAME },
      'catalog-id': { type: 'string' },
      'catalog-name': { type: 'string' },
      'no-copy': { type: 'boolean', default: false },
      'recommended-only': { type: 'boolean', default: false },
    },
  });

  let specs = [];
  let catalogId = values['catalog-id'];
  let catalogName = values['catalog-name'];
  let catalogDescription;
  let configBaseUrl = values['base-url'] ?? null;
  let configMirrors = [...(values.mirror ?? [])];

  if (values.config) {
    const { config, baseDir } = await loadReleaseConfig(values.config);
    specs = await resolvePackSpecsFromConfig(config, baseDir);
    catalogId = catalogId ?? config.catalog_id;
    catalogName = catalogName ?? config.name;
    catalogDescription = config.description;
    if (!configBaseUrl && config.base_url) configBaseUrl = config.base_url;
    if (Array.isArray(config.mirrors)) configMirrors = [...config.mirrors, ...configMirrors];
  } else if (positionals.length > 0) {
    specs = specsFromInputPaths(positionals);
  } else {
    console.error(
      'Usage: node tools/pack-publisher/src/cli.mjs --config tools/pack-publisher/pack-release.config.json [--out dist/pack-release] [--base-url <url>] [--mirror <url>] [--recommended-only] [--no-copy]',
    );
    process.exit(1);
  }

  if (values['recommended-only']) {
    specs = specs.filter(spec => spec.recommended);
  }

  const result = await buildReleaseBundle({
    specs,
    outDir: values.out,
    ...(catalogId ? { catalogId } : {}),
    ...(catalogName ? { catalogName } : {}),
    ...(catalogDescription ? { catalogDescription } : {}),
    catalogFilename: values['catalog-file'],
    baseUrl: configBaseUrl,
    mirrors: configMirrors,
    copyFiles: !values['no-copy'],
  });

  const totalMb = (result.totalBytes / (1024 * 1024)).toFixed(2);
  console.log(`Staged ${result.packCount} packs (${result.totalFoods.toLocaleString('en-US')} foods, ${totalMb} MB) -> ${result.outDir}`);
  console.log(`Catalog manifest: ${result.catalogPath}`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
