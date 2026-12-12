import officialPacks from '../../../src/catalog/officialPacks.json' with { type: 'json' };
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validatePack } from '../../pack-builder/src/validator.ts';

export const CATALOG_SCHEMA_VERSION = 1;
export const DEFAULT_CATALOG_FILENAME = 'packs-catalog.v1.json';

async function sha256File(filePath) {
  return new Promise((res, rej) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', rej);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => res(hash.digest('hex')));
  });
}

function readPackMeta(filePath) {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    const meta = db.prepare(
      'SELECT pack_id,name,version,kind,region,license,attribution_text,attribution_url,schema_version,built_at,food_count FROM pack_meta LIMIT 1',
    ).get();
    if (!meta) throw new Error(`Missing pack_meta row in ${filePath}`);
    const actualCount = db.prepare('SELECT COUNT(*) AS count FROM foods').get().count;
    return { ...meta, food_count: actualCount };
  } finally {
    db.close();
  }
}

function buildUrls(assetFileName, baseUrl, mirrors) {
  const urls = [];
  const addUrl = (base) => {
    const normalizedBase = base.endsWith('/') ? base : `${base}/`;
    const href = new URL(assetFileName, normalizedBase).toString();
    if (!urls.includes(href)) urls.push(href);
  };
  if (baseUrl) {
    addUrl(baseUrl);
  } else {
    // Relative filename keeps the catalog portable across GitHub Releases, R2, S3, GitHub Pages, or self-hosted servers.
    urls.push(assetFileName);
  }
  for (const mirror of mirrors ?? []) {
    if (mirror && mirror.trim()) addUrl(mirror.trim());
  }
  return urls;
}

function normalizeAssetName(packId, explicitAssetName) {
  if (explicitAssetName) return explicitAssetName;
  const safe = String(packId).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-|-$/g, '');
  return `${safe}.octpack.sqlite`;
}

/**
 * Expand declarative config items (explicit files + optional directories) into concrete pack specs.
 */
export async function resolvePackSpecsFromConfig(config, baseDir) {
  const specs = [];
  const seenSources = new Set();

  for (const item of config.packs ?? []) {
    const sourcePath = resolve(baseDir, item.source);
    if (!existsSync(sourcePath)) {
      if (item.optional) continue;
      throw new Error(`Configured pack file not found: ${sourcePath}`);
    }
    if (seenSources.has(sourcePath)) continue;
    seenSources.add(sourcePath);
    const copy = Object.hasOwn(officialPacks, item.official_pack) ? officialPacks[item.official_pack] : undefined;
    if (item.official_pack && !copy) throw new Error(`Unknown official pack: ${item.official_pack}`);
    specs.push({
      officialId: item.official_pack,
      sourcePath,
      assetName: item.asset_name ?? null,
      description: copy?.description ?? item.description ?? null,
      tags: copy ? [...copy.tags, ...copy.countries, ...Object.values(copy.examples ?? {})] : (Array.isArray(item.tags) ? item.tags : []),
      recommended: Boolean(item.recommended),
      defaultPriority: Number.isFinite(item.default_priority) ? item.default_priority : 200,
    });
  }

  for (const dirSpec of config.pack_dirs ?? []) {
    const dirPath = resolve(baseDir, dirSpec.dir);
    if (!existsSync(dirPath)) {
      if (dirSpec.optional) continue;
      throw new Error(`Configured pack directory not found: ${dirPath}`);
    }
    const entries = (await readdir(dirPath))
      .filter(name => name.endsWith('.octpack.sqlite'))
      .sort((a, b) => a.localeCompare(b));
    for (const fileName of entries) {
      const sourcePath = join(dirPath, fileName);
      if (seenSources.has(sourcePath)) continue;
      seenSources.add(sourcePath);
      const slug = fileName.replace(/\.octpack\.sqlite$/i, '');
      specs.push({
        sourcePath,
        assetName: null,
        description: dirSpec.description_template
          ? dirSpec.description_template.replaceAll('{slug}', slug)
          : null,
        tags: [...(Array.isArray(dirSpec.tags) ? dirSpec.tags : []), slug],
        recommended: Boolean(dirSpec.recommended),
        defaultPriority: Number.isFinite(dirSpec.default_priority) ? dirSpec.default_priority : 350,
      });
    }
  }

  return specs;
}

/**
 * Validate every pack, stage flat `.octpack.sqlite` assets, and emit a host-agnostic
 * `packs-catalog.v1.json` + `SHA256SUMS.txt` bundle ready for upload to any static host.
 */
export async function buildReleaseBundle(options) {
  const {
    specs,
    outDir,
    catalogId = 'opencalorietracker-official',
    catalogName = 'OpenCalorieTracker Food Packs',
    catalogDescription = 'Validated offline SQLite food packs with deterministic 11-nutrient profiles.',
    catalogFilename = DEFAULT_CATALOG_FILENAME,
    baseUrl = null,
    mirrors = [],
    copyFiles = true,
    updatedAt = new Date().toISOString(),
  } = options;

  if (!specs || specs.length === 0) {
    throw new Error('No .octpack.sqlite files specified to publish');
  }

  const resolvedOut = resolve(outDir);
  await mkdir(resolvedOut, { recursive: true });

  // Validate all inputs and check for source/output overlap BEFORE modifying or cleaning outDir.
  const sourcePathSet = new Set(specs.map(spec => resolve(spec.sourcePath)));
  const prepared = [];
  const seenPackIds = new Set();
  const seenAssetNames = new Set();

  for (const spec of specs) {
    const resolvedSource = resolve(spec.sourcePath);
    const report = validatePack(resolvedSource);
    if (!report.valid) {
      throw new Error(`Refusing to publish invalid pack ${resolvedSource}: ${report.errors.join('; ')}`);
    }
    const meta = readPackMeta(resolvedSource);
    if (spec.officialId && spec.officialId !== meta.pack_id) throw new Error(`Expected ${spec.officialId}, found ${meta.pack_id}`);
    if (seenPackIds.has(meta.pack_id)) {
      throw new Error(`Duplicate pack_id in release bundle: ${meta.pack_id} (${resolvedSource})`);
    }
    seenPackIds.add(meta.pack_id);

    const assetFileName = normalizeAssetName(meta.pack_id, spec.assetName);
    if (seenAssetNames.has(assetFileName)) {
      throw new Error(`Duplicate asset filename in release bundle: ${assetFileName}`);
    }
    seenAssetNames.add(assetFileName);

    const destinationPath = resolve(resolvedOut, assetFileName);
    if (copyFiles && resolvedSource === destinationPath) {
      throw new Error(`Output path overlaps input pack file: ${destinationPath} (use a separate --out directory or --no-copy)`);
    }

    const sizeBytes = statSync(resolvedSource).size;
    const sha256 = await sha256File(resolvedSource);
    prepared.push({ spec, resolvedSource, meta, assetFileName, destinationPath, sizeBytes, sha256 });
  }

  // Only clean stale staged files after validation succeeds, never deleting any source input file.
  const { rm } = await import('node:fs/promises');
  const existingEntries = await readdir(resolvedOut);
  await Promise.all(
    existingEntries
      .filter(name => {
        if (name === catalogFilename || name === 'SHA256SUMS.txt') return true;
        if (!copyFiles || !name.endsWith('.octpack.sqlite')) return false;
        return !sourcePathSet.has(resolve(resolvedOut, name));
      })
      .map(name => rm(join(resolvedOut, name), { force: true })),
  );

  const catalogPacks = [];
  const checksumLines = [];

  for (const { spec, resolvedSource, meta, assetFileName, destinationPath, sizeBytes, sha256 } of prepared) {
    if (copyFiles) {
      await copyFile(resolvedSource, destinationPath);
    }

    const tags = [...new Set((spec.tags ?? []).map(t => String(t).trim()).filter(Boolean))];
    const description = typeof spec.description === 'string'
      ? spec.description.replaceAll('{food_count}', meta.food_count.toLocaleString('en-US'))
      : null;
    catalogPacks.push({
      pack_id: meta.pack_id,
      name: spec.officialId ? officialPacks[spec.officialId].name : meta.name,
      description,
      version: meta.version,
      kind: meta.kind,
      region: meta.region ?? null,
      food_count: meta.food_count,
      schema_version: meta.schema_version,
      license: meta.license,
      attribution_text: meta.attribution_text,
      attribution_url: meta.attribution_url ?? null,
      size_bytes: sizeBytes,
      sha256,
      urls: buildUrls(assetFileName, baseUrl, mirrors),
      tags,
      recommended: Boolean(spec.recommended),
      default_priority: spec.defaultPriority ?? 200,
      built_at: meta.built_at ?? null,
    });
    checksumLines.push(`${sha256}  ${assetFileName}`);
  }

  // Sort recommended packs first by default_priority, then others alphabetically.
  catalogPacks.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    if (a.default_priority !== b.default_priority) return a.default_priority - b.default_priority;
    return a.name.localeCompare(b.name);
  });

  const catalog = {
    schema_version: CATALOG_SCHEMA_VERSION,
    catalog_id: catalogId,
    name: catalogName,
    description: catalogDescription,
    updated_at: updatedAt,
    packs: catalogPacks,
  };

  const catalogPath = join(resolvedOut, catalogFilename);
  await writeFile(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  await writeFile(join(resolvedOut, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`, 'utf8');

  const totalBytes = catalogPacks.reduce((sum, p) => sum + p.size_bytes, 0);
  const totalFoods = catalogPacks.reduce((sum, p) => sum + p.food_count, 0);

  return {
    outDir: resolvedOut,
    catalogPath,
    catalog,
    packCount: catalogPacks.length,
    totalBytes,
    totalFoods,
  };
}

export async function loadReleaseConfig(configPath) {
  const fullPath = resolve(configPath);
  const raw = JSON.parse(await readFile(fullPath, 'utf8'));
  return { config: raw, baseDir: resolve(fullPath, '..') };
}

export function specsFromInputPaths(paths) {
  return paths.map(filePath => {
    const resolved = resolve(filePath);
    return {
      sourcePath: resolved,
      assetName: basename(resolved),
      description: null,
      tags: [],
      recommended: true,
      defaultPriority: 200,
    };
  });
}
