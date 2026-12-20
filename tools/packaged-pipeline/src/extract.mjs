import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { createGunzip, createGzip } from 'node:zlib';

export const DEFAULT_OFF_CSV_URL =
  'https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz';

export const DEFAULT_OFF_PARQUET_URL =
  'https://huggingface.co/datasets/openfoodfacts/product-database/resolve/main/food.parquet';

const RELEVANT_NUTRIMENTS = [
  'energy-kcal', 'energy-kj', 'energy',
  'proteins', 'carbohydrates', 'fat',
  'fiber', 'sugars', 'saturated-fat',
  'sodium', 'salt', 'calcium', 'iron', 'potassium',
];

const PRIORITY_REGION_TAGS = [
  'en:india', 'en:united-states', 'en:canada', 'en:australia', 'en:new-zealand',
  'en:united-kingdom', 'en:singapore', 'en:united-arab-emirates', 'en:japan',
  'en:south-korea', 'en:brazil', 'en:mexico', 'en:south-africa', 'en:nigeria',
];

const PRIORITY_REGION_SET = new Set(PRIORITY_REGION_TAGS);

function escapeSqlString(value) {
  return String(value).replace(/'/g, "''");
}

function normalizeDuckValue(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'bigint') return Number(val);
  if (Array.isArray(val)) return val.map(normalizeDuckValue);
  if (typeof val === 'object') {
    if ('items' in val && Array.isArray(val.items)) {
      return val.items.map(normalizeDuckValue);
    }
    if ('entries' in val && typeof val.entries === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val.entries)) out[k] = normalizeDuckValue(v);
      return out;
    }
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = normalizeDuckValue(v);
    return out;
  }
  return val;
}

function splitTagList(raw) {
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function parseOptionalFloat(raw) {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Stream Open Food Facts' official tab-separated `.csv.gz` dump (remote URL or local file)
 * in a single sequential pass (~1.5 GB vs ~7.9 GB Parquet), filtering rows on the fly and
 * writing compact normalized candidate JSONL.gz.
 */
export async function extractFromCsv({
  csvSource = DEFAULT_OFF_CSV_URL,
  outPath,
  minGlobalScans = 3,
  minRegionalScans = 1,
  maxRows = null,
  log = console.error,
}) {
  await mkdir(dirname(outPath), { recursive: true });
  const isRemote = /^https?:\/\//i.test(csvSource);
  const startMs = Date.now();

  let byteStream;
  if (isRemote) {
    log(`Streaming Open Food Facts CSV.gz: ${csvSource}`);
    const response = await fetch(csvSource, {
      headers: { 'User-Agent': 'OpenCalorieTracker-PackPipeline/0.1 (https://github.com/dubeyKartikay/OpenCalorieTracker)' },
    });
    if (!response.ok || !response.body) {
      throw new Error(`Failed to fetch OFF CSV dump: HTTP ${response.status}`);
    }
    byteStream = Readable.fromWeb(response.body);
  } else {
    log(`Reading local Open Food Facts CSV: ${csvSource}`);
    byteStream = createReadStream(csvSource);
  }

  const isGzip = csvSource.toLowerCase().endsWith('.gz');
  const textStream = isGzip ? byteStream.pipe(createGunzip()) : byteStream;
  const rl = readline.createInterface({ input: textStream, crlfDelay: Infinity });

  const outGzip = outPath.endsWith('.gz') ? createGzip({ level: 6 }) : null;
  const fileStream = createWriteStream(outPath);
  const writer = outGzip ?? fileStream;
  if (outGzip) outGzip.pipe(fileStream);

  let colIdx = null;
  let totalScanned = 0;
  let rowsWritten = 0;

  try {
    for await (const line of rl) {
      if (colIdx === null) {
        const headers = line.split('\t');
        colIdx = new Map();
        for (let i = 0; i < headers.length; i++) {
          colIdx.set(headers[i].trim(), i);
        }
        if (!colIdx.has('code') || !colIdx.has('product_name')) {
          throw new Error('Unexpected OFF CSV header: missing code or product_name column');
        }
        continue;
      }

      totalScanned++;
      if (totalScanned % 250_000 === 0) {
        const sec = ((Date.now() - startMs) / 1000).toFixed(1);
        log(`  scanned ${totalScanned.toLocaleString('en-US')} rows -> ${rowsWritten.toLocaleString('en-US')} candidates (${sec}s)...`);
      }

      const cols = line.split('\t');
      const get = (name) => {
        const idx = colIdx.get(name);
        if (idx === undefined || idx >= cols.length) return '';
        return cols[idx];
      };

      const code = get('code').trim();
      if (code.length < 8 || code.length > 14) continue;
      if (get('no_nutrition_data') === '1' || get('no_nutrition_data').toLowerCase() === 'true') continue;

      const productName = get('product_name').trim();
      if (!productName) continue;

      const scansRaw = get('unique_scans_n');
      const uniqueScans = scansRaw ? Math.floor(Number(scansRaw) || 0) : 0;
      const countriesRaw = get('countries_tags');
      const countries = splitTagList(countriesRaw);

      const passesScanFilter =
        uniqueScans >= minGlobalScans
        || (uniqueScans >= minRegionalScans && countries.some((c) => PRIORITY_REGION_SET.has(c)))
        || countries.length >= 3;
      if (!passesScanFilter) continue;

      const kcal = parseOptionalFloat(get('energy-kcal_100g'));
      const kj = parseOptionalFloat(get('energy-kj_100g')) ?? parseOptionalFloat(get('energy_100g'));
      const proteins = parseOptionalFloat(get('proteins_100g'));
      const carbs = parseOptionalFloat(get('carbohydrates_100g'));
      const fat = parseOptionalFloat(get('fat_100g'));
      if ((kcal === null && kj === null) || proteins === null || carbs === null || fat === null) continue;

      const nutriments = {
        'energy-kcal_100g': kcal,
        'energy-kj_100g': kj,
        proteins_100g: proteins,
        carbohydrates_100g: carbs,
        fat_100g: fat,
        fiber_100g: parseOptionalFloat(get('fiber_100g')),
        sugars_100g: parseOptionalFloat(get('sugars_100g')),
        'saturated-fat_100g': parseOptionalFloat(get('saturated-fat_100g')),
        sodium_100g: parseOptionalFloat(get('sodium_100g')),
        salt_100g: parseOptionalFloat(get('salt_100g')),
        calcium_100g: parseOptionalFloat(get('calcium_100g')),
        iron_100g: parseOptionalFloat(get('iron_100g')),
        potassium_100g: parseOptionalFloat(get('potassium_100g')),
      };

      const rowObj = {
        code,
        product_name: productName,
        brands: get('brands') || null,
        brands_tags: splitTagList(get('brands_tags')),
        quantity: get('quantity') || null,
        product_quantity: get('product_quantity') || null,
        product_quantity_unit: get('product_quantity_unit') || null,
        serving_size: get('serving_size') || null,
        serving_quantity: get('serving_quantity') || null,
        nutrition_data_per: get('nutrition_data_per') || null,
        lang: get('lang') || null,
        completeness: parseOptionalFloat(get('completeness')),
        unique_scans_n: uniqueScans,
        countries_tags: countries,
        categories_tags: splitTagList(get('categories_tags')),
        no_nutrition_data: false,
        nutriments,
      };

      const serialized = `${JSON.stringify(rowObj)}\n`;
      if (!writer.write(serialized)) {
        await new Promise((resolve) => writer.once('drain', resolve));
      }
      rowsWritten++;
      if (Number.isInteger(maxRows) && maxRows > 0 && rowsWritten >= maxRows) {
        rl.close();
        byteStream.destroy();
        break;
      }
    }
  } catch (err) {
    // Expected when stopping early on --max-rows
    if (!(Number.isInteger(maxRows) && maxRows > 0 && rowsWritten >= maxRows)) {
      throw err;
    }
  }

  await new Promise((resolve, reject) => {
    fileStream.once('finish', resolve);
    fileStream.once('error', reject);
    if (outGzip) {
      outGzip.once('error', reject);
      outGzip.end();
    } else {
      fileStream.end();
    }
  });

  const elapsedSec = Number(((Date.now() - startMs) / 1000).toFixed(2));
  log(
    `CSV extraction complete: scanned ${totalScanned.toLocaleString('en-US')} rows -> ${rowsWritten.toLocaleString('en-US')} candidates -> ${outPath} (${elapsedSec}s)`,
  );
  return { totalScanned, rowsWritten, outPath, elapsedSec };
}

/**
 * Extract filtered Open Food Facts candidate rows from a local (or remote) `food.parquet`
 * using DuckDB with column pruning & predicate pushdown, streaming straight to a
 * compact `.jsonl.gz` cache file.
 */
export async function extractFromParquet({
  parquetSource = DEFAULT_OFF_PARQUET_URL,
  outPath,
  minGlobalScans = 3,
  minRegionalScans = 1,
  maxRows = null,
  log = console.error,
}) {
  const { DuckDBInstance } = await import('@duckdb/node-api');
  await mkdir(dirname(outPath), { recursive: true });

  const isRemote = /^https?:\/\//i.test(parquetSource);
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();

  try {
    if (isRemote) {
      log(`Enabling DuckDB httpfs for remote Parquet: ${parquetSource}`);
      await connection.run('INSTALL httpfs; LOAD httpfs;');
    }

    const nutrientListSql = RELEVANT_NUTRIMENTS.map((n) => `'${n}'`).join(', ');
    const regionListSql = PRIORITY_REGION_TAGS.map((t) => `'${t}'`).join(', ');
    const limitSql = Number.isInteger(maxRows) && maxRows > 0 ? `LIMIT ${maxRows}` : '';

    const sql = `
      SELECT
        code,
        product_name,
        brands,
        brands_tags,
        quantity,
        product_quantity,
        product_quantity_unit,
        serving_size,
        serving_quantity,
        nutrition_data_per,
        lang,
        completeness,
        coalesce(unique_scans_n, 0) AS unique_scans_n,
        coalesce(scans_n, 0) AS scans_n,
        countries_tags,
        categories_tags,
        no_nutrition_data,
        list_filter(
          nutriments,
          x -> lower(x.name) IN (${nutrientListSql})
        ) AS nutriments
      FROM read_parquet('${escapeSqlString(parquetSource)}')
      WHERE code IS NOT NULL
        AND length(trim(code)) BETWEEN 8 AND 14
        AND coalesce(no_nutrition_data, false) = false
        AND len(coalesce(product_name, [])) > 0
        AND len(coalesce(nutriments, [])) > 0
        AND (
          coalesce(unique_scans_n, 0) >= ${Number(minGlobalScans)}
          OR (
            coalesce(unique_scans_n, 0) >= ${Number(minRegionalScans)}
            AND list_has_any(coalesce(countries_tags, []), [${regionListSql}])
          )
          OR len(coalesce(countries_tags, [])) >= 3
        )
      ${limitSql}
    `;

    log(`Querying Open Food Facts Parquet (minGlobalScans=${minGlobalScans}, minRegionalScans=${minRegionalScans})...`);
    const reader = await connection.stream(sql);

    const outStream = outPath.endsWith('.gz')
      ? createGzip({ level: 6 })
      : null;
    const fileStream = createWriteStream(outPath);
    const writer = outStream ?? fileStream;
    if (outStream) outStream.pipe(fileStream);

    let rowsWritten = 0;
    const startMs = Date.now();

    while (true) {
      const chunk = await reader.fetchChunk();
      if (!chunk || chunk.rowCount === 0) break;
      const rows = chunk.getRowObjects(reader.columnNames());
      for (const rawRow of rows) {
        const cleanRow = normalizeDuckValue(rawRow);
        const line = `${JSON.stringify(cleanRow)}\n`;
        if (!writer.write(line)) {
          await new Promise((resolve) => writer.once('drain', resolve));
        }
        rowsWritten++;
      }
      if (rowsWritten > 0 && rowsWritten % 50_000 === 0) {
        const sec = ((Date.now() - startMs) / 1000).toFixed(1);
        log(`  extracted ${rowsWritten.toLocaleString('en-US')} candidate rows (${sec}s)...`);
      }
    }

    await new Promise((resolve, reject) => {
      fileStream.once('finish', resolve);
      fileStream.once('error', reject);
      if (outStream) {
        outStream.once('error', reject);
        outStream.end();
      } else {
        fileStream.end();
      }
    });

    const elapsedSec = Number(((Date.now() - startMs) / 1000).toFixed(2));
    log(`Extraction complete: ${rowsWritten.toLocaleString('en-US')} candidate rows -> ${outPath} (${elapsedSec}s)`);
    return { rowsWritten, outPath, elapsedSec };
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

/** Stream JSONL or JSONL.gz line by line into parsed objects. */
export async function* streamJsonl(filePath) {
  const raw = createReadStream(filePath);
  const input = filePath.endsWith('.gz') ? raw.pipe(createGunzip()) : raw;
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    yield JSON.parse(trimmed);
  }
}
