# Everyday Packaged Foods pipeline

Builds a single offline `.octpack.sqlite` food pack (`everyday-packaged.octpack.sqlite`) containing the most popular everyday packaged & branded foods (energy drinks, sodas, snacks, chocolates, dairy, protein bars, pantry staples) from Open Food Facts (`ODbL-1.0`, nutrition/text data only — no images).

## Quick start

Use Node.js 24 or newer.

```bash
npm --prefix tools/pack-builder install --no-package-lock
npm --prefix tools/packaged-pipeline install
npm --prefix tools/packaged-pipeline test
```

### Option 1 — One-shot build directly from Open Food Facts CSV.gz (fastest, ~1.5 GB sequential stream)

Streams `en.openfoodfacts.org.products.csv.gz` over HTTPS in ~80–120s, caches compact filtered candidates at `dist/candidates.jsonl.gz`, and compiles `dist/broad-packs/everyday-packaged.octpack.sqlite`:

```bash
cd tools/packaged-pipeline
node src/cli.mjs run --remote
```

Re-running without `--refresh` reuses `dist/candidates.jsonl.gz` so you can tune `--limit` (default `100,000`) or ranking in seconds without hitting the network again.

### Option 2 — Build from a locally downloaded `food.parquet`, `.csv.gz`, or `.jsonl.gz`

```bash
cd tools/packaged-pipeline
# From a local Parquet file (via DuckDB):
node src/cli.mjs run --parquet /path/to/food.parquet

# From a local OFF CSV.gz dump:
node src/cli.mjs run --csv /path/to/en.openfoodfacts.org.products.csv.gz

# Or directly from a JSONL / JSONL.gz file:
node src/cli.mjs build --input /path/to/openfoodfacts-products.jsonl.gz \
  --out ../../dist/broad-packs/everyday-packaged.octpack.sqlite
```

## How popularity & quality are decided

1. **Physics & hygiene filtering (`src/nutrition.mjs`, `src/normalize.mjs`):**
   - Requires valid barcode (EAN-13 / UPC-A / EAN-8 / UPC-E / GTIN-14), clean display name, and core macros (`kcal`, `protein_g`, `carbs_g`, `fat_g`).
   - Rejects impossible crowdsourced rows (`kcal > 950`, `P + C + F > 106 g`, severe Atwater mismatch, and accidental `0 / 0 / 0 / 0` placeholders on non-zero-cal foods).
   - Preserves `NULL != 0` strictly for optional nutrients (`fiber`, `sugar`, `sat_fat`, `sodium`, `calcium`, `iron`, `potassium`).
2. **Variant-safe SKU deduplication (`src/dedupe.mjs`):**
   - Collapses multi-size / multipack / multi-country SKUs of the same product (e.g., 250 ml, 355 ml, and 4×250 ml Red Bull cans) into **one clean food row**, summing `unique_scans_n`, merging all valid barcodes into `food_barcodes`, and merging distinct single-unit sizes into `food_units`.
   - Never merges distinct variants (e.g., *Red Bull Energy Drink* vs *Red Bull Sugarfree* stay separate).
3. **Country-stratified popularity selection (`src/rank.mjs`):**
   - Raw OFF `unique_scans_n` is heavily skewed toward France/EU. To keep one balanced global pack without French supermarket private labels crowding out other regions, selection allocates balanced strata across:
     - **30% Global multi-country staples & major global brands**
     - **20% India** (low scan floor so everyday Indian brands are included)
     - **22% US / Canada / Australia / New Zealand**
     - **18% UK & Europe** (with a 28% per-country cap inside Europe)
     - **10% Rest of World** (+ country-capped overflow fill up to `--limit`, default `100,000`)
   - Calibrates `quality_score ∈ [0.10, 1.00]` from within-stratum scan rank + global scan volume + multi-country reach + nutrition completeness, driving `search_priority` in schema v2 packs.
