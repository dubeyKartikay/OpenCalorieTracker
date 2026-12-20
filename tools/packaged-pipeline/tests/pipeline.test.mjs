import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { buildPackagedPack, normalizeOffRow } from '../src/build.mjs';
import { deduplicateCandidates, stripPackSizeSuffix } from '../src/dedupe.mjs';
import { extractFromCsv, extractFromParquet } from '../src/extract.mjs';
import { selectAndScoreProducts } from '../src/rank.mjs';
import { cleanServingLabel } from '../src/units.mjs';

function offParquetRow(overrides = {}) {
  return {
    code: '9002490100070',
    product_name: [
      { lang: 'main', text: 'Red Bull Energy Drink' },
      { lang: 'en', text: 'Red Bull Energy Drink' },
    ],
    brands: 'Red Bull, Red Bull GmbH',
    brands_tags: ['en:red-bull'],
    quantity: '250 ml',
    product_quantity: '250',
    product_quantity_unit: 'ml',
    serving_size: '1 can (250 ml)',
    serving_quantity: '250',
    nutrition_data_per: '100ml',
    lang: 'en',
    completeness: 0.9,
    unique_scans_n: 12000,
    scans_n: 20000,
    countries_tags: ['en:united-states', 'en:india', 'en:united-kingdom', 'en:germany'],
    categories_tags: ['en:beverages', 'en:energy-drinks'],
    no_nutrition_data: false,
    nutriments: [
      { name: 'energy-kcal', '100g': 45, serving: 112.5, unit: 'kcal' },
      { name: 'proteins', '100g': 0, serving: 0, unit: 'g' },
      { name: 'carbohydrates', '100g': 11, serving: 27.5, unit: 'g' },
      { name: 'fat', '100g': 0, serving: 0, unit: 'g' },
      { name: 'sugars', '100g': 11, serving: 27.5, unit: 'g' },
      { name: 'sodium', '100g': 0.04, serving: 0.1, unit: 'g' },
    ],
    ...overrides,
  };
}

describe('normalizeOffRow & nutrition validation', () => {
  it('parses valid Parquet-shaped OFF rows and preserves NULL != 0 for missing optional nutrients', () => {
    const res = normalizeOffRow(offParquetRow());
    assert.equal(res.ok, true);
    const c = res.candidate;
    assert.equal(c.name, 'Red Bull Energy Drink');
    assert.equal(c.brand, 'Red Bull');
    assert.equal(c.category, 'Energy Drinks');
    assert.equal(c.basis, 'per_100ml');
    assert.equal(c.serving_ml, 250);
    assert.equal(c.serving_g, null);
    assert.equal(c.nutrients.kcal, 45);
    assert.equal(c.nutrients.carbs_g, 11);
    assert.equal(c.nutrients.sugar_g, 11);
    assert.equal(c.nutrients.sodium_mg, 40);
    // Missing optional nutrients MUST stay null, never 0
    assert.equal(c.nutrients.fiber_g, null);
    assert.equal(c.nutrients.calcium_mg, null);
    assert.equal(c.nutrients.iron_mg, null);
    assert.equal(c.nutrients.potassium_mg, null);
    assert.equal(c.barcode.symbology, 'EAN-13');
    assert.equal(c.barcode.gtin14, '09002490100070');
  });

  it('parses JSONL flat nutriments and prepends brand to overly generic names', () => {
    const res = normalizeOffRow({
      code: '070847811169', // valid 12-digit UPC-A (Monster Energy)
      product_name: 'Energy Drink',
      brands: 'MONSTER ENERGY',
      quantity: '473 ml',
      serving_size: '473 ml',
      nutrition_data_per: '100ml',
      unique_scans_n: 9000,
      countries_tags: ['en:united-states', 'en:canada', 'en:india'],
      categories_tags: ['en:energy-drinks'],
      nutriments: {
        'energy-kcal_100g': 47,
        proteins_100g: 0,
        carbohydrates_100g: 11.4,
        fat_100g: 0,
        sugars_100g: 11,
        salt_100g: 0.19,
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.candidate.brand, 'Monster Energy');
    assert.equal(res.candidate.name, 'Monster Energy Drink');
    assert.equal(res.candidate.barcode.symbology, 'UPC-A');
    assert.equal(res.candidate.nutrients.sodium_mg, 74.7);
  });

  it('rejects broken crowdsourced physics (kJ-as-kcal, macro sum > 106, bad check digit, suspicious all-zeros)', () => {
    // Bad check digit
    assert.equal(normalizeOffRow(offParquetRow({ code: '9002490100079' })).reason, 'invalid_barcode');

    // kJ entered into kcal field on a solid snack (45g carbs = 180 kcal, entered as 750 kcal)
    const kjAsKcal = normalizeOffRow(offParquetRow({
      product_name: [{ lang: 'en', text: 'Salted Crackers' }],
      brands: 'TestBrand',
      quantity: '100 g',
      product_quantity: '100',
      product_quantity_unit: 'g',
      nutrition_data_per: '100g',
      categories_tags: ['en:snacks'],
      nutriments: [
        { name: 'energy-kcal', '100g': 750 },
        { name: 'proteins', '100g': 2 },
        { name: 'carbohydrates', '100g': 45 },
        { name: 'fat', '100g': 1 },
      ],
    }));
    assert.equal(kjAsKcal.ok, false);
    assert.equal(kjAsKcal.reason, 'atwater_kcal_too_high');

    // Macro sum > 106g per 100g
    const over100 = normalizeOffRow(offParquetRow({
      nutriments: [
        { name: 'energy-kcal', '100g': 500 },
        { name: 'proteins', '100g': 40 },
        { name: 'carbohydrates', '100g': 50 },
        { name: 'fat', '100g': 30 },
      ],
    }));
    assert.equal(over100.ok, false);
    assert.equal(over100.reason, 'macro_sum_over_106');

    // Suspicious all-zero chocolate bar
    const zeroChocolate = normalizeOffRow(offParquetRow({
      product_name: [{ lang: 'en', text: 'Milk Chocolate Bar' }],
      brands: 'Cadbury',
      nutrition_data_per: '100g',
      quantity: '100 g',
      product_quantity: '100',
      product_quantity_unit: 'g',
      categories_tags: ['en:chocolates'],
      nutriments: [
        { name: 'energy-kcal', '100g': 0 },
        { name: 'proteins', '100g': 0 },
        { name: 'carbohydrates', '100g': 0 },
        { name: 'fat', '100g': 0 },
      ],
    }));
    assert.equal(zeroChocolate.ok, false);
    assert.equal(zeroChocolate.reason, 'suspicious_all_zero');

    // Legitimate zero-calorie drink MUST pass!
    const zeroEnergy = normalizeOffRow(offParquetRow({
      product_name: [{ lang: 'en', text: 'Monster Energy Ultra Zero' }],
      brands: 'Monster Energy',
      nutriments: [
        { name: 'energy-kcal', '100g': 0 },
        { name: 'proteins', '100g': 0 },
        { name: 'carbohydrates', '100g': 0 },
        { name: 'fat', '100g': 0 },
      ],
    }));
    assert.equal(zeroEnergy.ok, true);
  });

  it('cleans price tags, casing, and messy OFF serving labels while dropping redundant 100g units', () => {
    const lays = normalizeOffRow(offParquetRow({
      code: '8901491101837',
      product_name: [{ lang: 'en', text: 'Lays Classics Salted 20rs' }],
      brands: 'lays',
      quantity: '50 g',
      product_quantity: '50',
      product_quantity_unit: 'g',
      serving_size: '100 g',
      serving_quantity: '100',
      nutrition_data_per: '100g',
      categories_tags: ['en:potato-crisps'],
      nutriments: [
        { name: 'energy-kcal', '100g': 540 },
        { name: 'proteins', '100g': 7 },
        { name: 'carbohydrates', '100g': 53 },
        { name: 'fat', '100g': 34 },
      ],
    }));
    assert.equal(lays.ok, true);
    assert.equal(lays.candidate.name, 'Lays Classics Salted');
    assert.equal(lays.candidate.brand, "Lay's");
    // Redundant 100g serving dropped, 50g pack kept
    assert.deepEqual(lays.candidate.units.map((u) => u.label), ['1 pack (50 g)']);

    assert.equal(cleanServingLabel('8 OZA (240 ml)', null, 240, 'can'), '1 can (240 ml)');
    assert.equal(cleanServingLabel('1 unt per serving (20 fl oz)', null, 591, 'bottle'), '1 bottle (591 ml)');
    assert.equal(cleanServingLabel('1.0 portion (250.0 ml)', null, 250, 'can'), '1 can (250 ml)');
    assert.equal(cleanServingLabel('100 ml (100 ml)', null, 100, 'serving'), '1 serving (100 ml)');

    const lower = normalizeOffRow(offParquetRow({
      code: '8904063200426',
      product_name: [{ lang: 'en', text: 'salted peanuts' }],
      brands: 'haldirams',
      quantity: '200 g',
      product_quantity: '200',
      product_quantity_unit: 'g',
      serving_size: '30 g',
      nutrition_data_per: '100g',
      categories_tags: ['en:nuts-and-their-products'],
      nutriments: [
        { name: 'energy-kcal', '100g': 610 },
        { name: 'proteins', '100g': 24 },
        { name: 'carbohydrates', '100g': 20 },
        { name: 'fat', '100g': 49 },
      ],
    }));
    assert.equal(lower.ok, true);
    assert.equal(lower.candidate.name, 'Salted Peanuts');
    assert.equal(lower.candidate.brand, "Haldiram's");
  });

  it('rejects vandalism, numeric/non-Latin junk names, preserves geographic brands, caps corrupt minerals, and fixes basis mismatches', () => {
    // Vandalism edit-war text must be rejected
    assert.equal(
      normalizeOffRow(offParquetRow({
        product_name: [{ lang: 'en', text: 'Do not add English, this Barcode is for German product only you. And stop editing bullshit you moron!' }],
      })).ok,
      false,
    );

    // Pure numeric / 2-char / purely non-Latin junk rejected
    assert.equal(normalizeOffRow(offParquetRow({ product_name: [{ lang: 'en', text: '24' }] })).ok, false);
    assert.equal(normalizeOffRow(offParquetRow({ product_name: [{ lang: 'en', text: '’s' }] })).ok, false);
    assert.equal(normalizeOffRow(offParquetRow({ product_name: [{ lang: 'ar', text: 'اكوافينا' }] })).ok, false);

    // Preserves "Reflets de France" brand intact while stripping corporate/emoji tails
    const cheese = normalizeOffRow(offParquetRow({
      code: '3250391000012',
      product_name: [{ lang: 'en', text: 'Brie de Meaux 4001518117019' }],
      brands: 'Reflets de France',
      nutrition_data_per: '100g',
      quantity: '200 g',
      product_quantity: '200',
      product_quantity_unit: 'g',
      categories_tags: ['en:cheeses'],
      nutriments: [
        { name: 'energy-kcal', '100g': 310 },
        { name: 'proteins', '100g': 20 },
        { name: 'carbohydrates', '100g': 0.5 },
        { name: 'fat', '100g': 25 },
        // Corrupt mg-entered-as-g values -> nulled out instead of keeping 40,000mg sodium / 20,000mg calcium!
        { name: 'sodium', '100g': 40 },
        { name: 'calcium', '100g': 20 },
        { name: 'iron', '100g': 0.5 },
        { name: 'potassium', '100g': 15 },
      ],
    }));
    assert.equal(cheese.ok, true);
    assert.equal(cheese.candidate.brand, 'Reflets de France');
    assert.equal(cheese.candidate.name, 'Brie de Meaux');
    assert.equal(cheese.candidate.nutrients.sodium_mg, null);
    assert.equal(cheese.candidate.nutrients.calcium_mg, null);
    assert.equal(cheese.candidate.nutrients.iron_mg, null);
    assert.equal(cheese.candidate.nutrients.potassium_mg, null);

    // Solid biscuit mislabeled as 100ml gets corrected to per_100g
    const biscuit = normalizeOffRow(offParquetRow({
      code: '8901063010109',
      product_name: [{ lang: 'en', text: 'Milk Bikis' }],
      brands: 'Britannia',
      nutrition_data_per: '100ml',
      quantity: '100 g',
      categories_tags: ['en:biscuits'],
      nutriments: [
        { name: 'energy-kcal', '100g': 480 },
        { name: 'proteins', '100g': 7 },
        { name: 'carbohydrates', '100g': 70 },
        { name: 'fat', '100g': 19 },
      ],
    }));
    assert.equal(biscuit.ok, true);
    assert.equal(biscuit.candidate.basis, 'per_100g');

    // Messy fractional / shouting / non-English unit labels cleaned cleanly
    assert.equal(cleanServingLabel('0.333 pack (31 g)', 31, null, 'serving'), '1 serving (31 g)');
    assert.equal(cleanServingLabel('30 g (pour: 30 g)', 30, null, 'serving'), '1 serving (30 g)');
    assert.equal(cleanServingLabel('4 COOKIES (31 g)', 31, null, 'serving'), '4 cookies (31 g)');
    assert.equal(cleanServingLabel('1 cookies (11 g)', 11, null, 'serving'), '1 cookie (11 g)');
    assert.equal(cleanServingLabel('1 colher de sopa (20 g)', 20, null, 'serving'), '1 serving (20 g)');
    assert.equal(cleanServingLabel('1 tasse (250 ml)', null, 250, 'serving'), '1 cup (250 ml)');
    assert.equal(cleanServingLabel('2 tranches (40 g)', 40, null, 'serving'), '2 slices (40 g)');
    assert.equal(cleanServingLabel('1 barre (45 g)', 45, null, 'bar'), '1 bar (45 g)');

    // Critical Pass A regression: en:non-alcoholic-beverages MUST NOT bypass Atwater!
    const badRedBull = normalizeOffRow(offParquetRow({
      categories_tags: ['en:non-alcoholic-beverages', 'en:energy-drinks'],
      nutriments: [
        { name: 'energy-kcal', '100g': 463 },
        { name: 'proteins', '100g': 0 },
        { name: 'carbohydrates', '100g': 11 },
        { name: 'fat', '100g': 0 },
      ],
    }));
    assert.equal(badRedBull.ok, false);

    // RTD soft drink with per-can calories entered as 100ml (> 70 kcal/100ml) rejected
    const badSprite = normalizeOffRow(offParquetRow({
      product_name: [{ lang: 'en', text: 'Sprite' }],
      brands: 'Coca-Cola',
      categories_tags: ['en:sodas'],
      nutriments: [
        { name: 'energy-kcal', '100g': 85 },
        { name: 'proteins', '100g': 0 },
        { name: 'carbohydrates', '100g': 21 },
        { name: 'fat', '100g': 0 },
      ],
    }));
    assert.equal(badSprite.ok, false);
    assert.equal(badSprite.reason, 'rtd_drink_kcal_too_high');

    // Oil bottle package size (500 ml) must NEVER become serving_ml (would be 4,500 kcal!)
    const oliveOil = normalizeOffRow(offParquetRow({
      code: '8005510001501',
      product_name: [{ lang: 'en', text: 'Extra Virgin Olive Oil' }],
      brands: 'Monini',
      quantity: '500 ml',
      product_quantity: '500',
      product_quantity_unit: 'ml',
      serving_size: '500 ml',
      serving_quantity: '500',
      nutrition_data_per: '100ml',
      categories_tags: ['en:oils'],
      nutriments: [
        { name: 'energy-kcal', '100g': 828 },
        { name: 'proteins', '100g': 0 },
        { name: 'carbohydrates', '100g': 0 },
        { name: 'fat', '100g': 92 },
      ],
    }));
    assert.equal(oliveOil.ok, true);
    assert.equal(oliveOil.candidate.serving_ml, null);

    // HTML entities decoded, corporate tails cleaned, non-foods & unbranded rejected
    const pringlesHtml = normalizeOffRow(offParquetRow({
      code: '5053990156009',
      product_name: [{ lang: 'en', text: 'Sour Cream &amp;amp; Onion' }],
      brands: 'Ferrero Technical Services',
      nutrition_data_per: '100g',
      quantity: '165 g',
      categories_tags: ['en:potato-crisps'],
      nutriments: [
        { name: 'energy-kcal', '100g': 525 },
        { name: 'proteins', '100g': 6 },
        { name: 'carbohydrates', '100g': 56 },
        { name: 'fat', '100g': 30 },
      ],
    }));
    assert.equal(pringlesHtml.ok, true);
    assert.equal(pringlesHtml.candidate.name, 'Sour Cream & Onion');
    assert.equal(pringlesHtml.candidate.brand, 'Ferrero');

    assert.equal(normalizeOffRow(offParquetRow({ brands: null, brands_tags: [] })).reason, 'missing_brand');
    assert.equal(normalizeOffRow(offParquetRow({ product_name: [{ lang: 'en', text: 'Fish Oil Capsules' }] })).ok, false);
    assert.equal(normalizeOffRow(offParquetRow({ product_name: [{ lang: 'ru', text: 'Соус Barilla Olive' }] })).ok, false);
  });
});

describe('SKU deduplication & stratified ranking', () => {
  it('merges parent-brand vs consumer-brand duplicates with slight macro rounding differences (Nutella)', () => {
    const n1 = normalizeOffRow(offParquetRow({
      code: '3017620422003',
      product_name: [{ lang: 'en', text: 'Nutella' }],
      brands: 'Ferrero',
      quantity: '400 g',
      product_quantity: '400',
      product_quantity_unit: 'g',
      serving_size: '15 g',
      nutrition_data_per: '100g',
      categories_tags: ['en:spreads'],
      unique_scans_n: 3000,
      nutriments: [
        { name: 'energy-kcal', '100g': 539 },
        { name: 'proteins', '100g': 6.3 },
        { name: 'carbohydrates', '100g': 57.5 },
        { name: 'fat', '100g': 30.9 },
      ],
    })).candidate;
    const n2 = normalizeOffRow(offParquetRow({
      code: '3017620425035',
      product_name: [{ lang: 'en', text: 'Nutella' }],
      brands: 'Nutella',
      quantity: '200 g',
      product_quantity: '200',
      product_quantity_unit: 'g',
      serving_size: '15 g',
      nutrition_data_per: '100g',
      categories_tags: ['en:spreads'],
      unique_scans_n: 1500,
      nutriments: [
        { name: 'energy-kcal', '100g': 539 },
        { name: 'proteins', '100g': 6.3 },
        { name: 'carbohydrates', '100g': 57.5 },
        { name: 'fat', '100g': 30.9 },
      ],
    })).candidate;
    const n3 = normalizeOffRow(offParquetRow({
      code: '0009800800049',
      product_name: [{ lang: 'en', text: 'Nutella' }],
      brands: 'Ferrero',
      quantity: '370 g',
      product_quantity: '370',
      product_quantity_unit: 'g',
      serving_size: '37 g',
      nutrition_data_per: '100g',
      categories_tags: ['en:spreads'],
      unique_scans_n: 500,
      nutriments: [
        { name: 'energy-kcal', '100g': 533.3 },
        { name: 'proteins', '100g': 6.3 },
        { name: 'carbohydrates', '100g': 57.5 },
        { name: 'fat', '100g': 30.9 },
      ],
    })).candidate;

    const deduped = deduplicateCandidates([n1, n2, n3]);
    assert.equal(deduped.stats.uniqueCount, 1);
    assert.equal(deduped.items[0].uniqueScans, 5000);
    assert.equal(deduped.items[0].barcodes.length, 3);
  });
  it('merges multi-size / multipack Red Bull SKUs into one food with merged barcodes & units while keeping Sugarfree distinct', () => {
    const rb250 = normalizeOffRow(offParquetRow({
      code: '9002490100070',
      product_name: [{ lang: 'en', text: 'Red Bull Energy Drink 250ml' }],
      quantity: '250 ml',
      serving_size: '250 ml',
      unique_scans_n: 12000,
    })).candidate;

    const rb355 = normalizeOffRow(offParquetRow({
      code: '611269991000', // valid UPC-A
      product_name: [{ lang: 'en', text: 'Red Bull Energy Drink 355 ml' }],
      quantity: '355 ml',
      serving_size: '355 ml',
      unique_scans_n: 8000,
      nutriments: [
        { name: 'energy-kcal', '100g': 46 },
        { name: 'proteins', '100g': 0 },
        { name: 'carbohydrates', '100g': 11.2 },
        { name: 'fat', '100g': 0 },
        { name: 'sugars', '100g': 11 },
      ],
    })).candidate;

    const rb4pack = normalizeOffRow(offParquetRow({
      code: '9002490205973',
      product_name: [{ lang: 'en', text: 'Red Bull Energy Drink 4x250ml' }],
      quantity: '4 x 250 ml',
      serving_size: '250 ml',
      unique_scans_n: 3000,
    })).candidate;

    const rbSugarFree = normalizeOffRow(offParquetRow({
      code: '9002490205997',
      product_name: [{ lang: 'en', text: 'Red Bull Sugarfree' }],
      quantity: '250 ml',
      serving_size: '250 ml',
      unique_scans_n: 6000,
      nutriments: [
        { name: 'energy-kcal', '100g': 3 },
        { name: 'proteins', '100g': 0 },
        { name: 'carbohydrates', '100g': 0 },
        { name: 'fat', '100g': 0 },
      ],
    })).candidate;

    assert.equal(stripPackSizeSuffix('Red Bull Energy Drink 4x250ml'), 'Red Bull Energy Drink');
    const deduped = deduplicateCandidates([rb250, rb355, rb4pack, rbSugarFree]);
    assert.equal(deduped.stats.uniqueCount, 2);
    assert.equal(deduped.stats.mergedSkuCount, 2);

    const regular = deduped.items.find((i) => i.name === 'Red Bull Energy Drink');
    const sugarfree = deduped.items.find((i) => i.name === 'Red Bull Sugarfree');
    assert.ok(regular);
    assert.ok(sugarfree);
    assert.equal(regular.uniqueScans, 23000);
    assert.equal(regular.barcodes.length, 3);
    assert.ok(regular.units.some((u) => u.ml === 250));
    assert.ok(regular.units.some((u) => u.ml === 355));
  });

  it('prevents high-scan French items from crowding out Indian and US items', () => {
    const makeItem = (idx, country, scans, brand = `Brand${idx}`) => ({
      id: `off:0000000000${String(idx).padStart(4, '0')}`,
      name: `${brand} Product ${idx}`,
      brand,
      category: 'Snacks',
      prep_state: 'prepared',
      basis: 'per_100g',
      serving_g: 30,
      serving_ml: null,
      nutrients: {
        kcal: 400, protein_g: 8, carbs_g: 60, fat_g: 14,
        fiber_g: 3, sugar_g: 10, sat_fat_g: 4, sodium_mg: 300,
        calcium_mg: null, iron_mg: null, potassium_mg: null,
      },
      optionalPresent: 4,
      uniqueScans: scans,
      skuCount: 1,
      countries: [country],
      barcodes: [{ raw_code: '9002490100070', symbology: 'EAN-13' }],
      units: [{ label: '1 pack (30 g)', grams: 30, ml: null }],
      aliases: [],
    });

    const items = [
      // 30 high-scan French store-brand items (including Francophone-only multi-country tags!)
      ...Array.from({ length: 30 }, (_, i) => ({
        ...makeItem(i + 1, 'france', 5000 - i * 10, `Carrefour${i}`),
        countries: ['france', 'belgium', 'switzerland', 'reunion'],
      })),
      // 10 lower-scan Indian items
      ...Array.from({ length: 10 }, (_, i) => makeItem(100 + i, 'india', 20 - i, `Haldiram${i}`)),
      // 10 US items
      ...Array.from({ length: 10 }, (_, i) => makeItem(200 + i, 'united-states', 500 - i * 10, `UsBrand${i}`)),
    ];

    const ranked = selectAndScoreProducts(items, { limit: 20 });
    assert.equal(ranked.items.length, 20);
    // Francophone-only supermarket items must NOT qualify for the global stratum
    assert.equal(ranked.stats.stratumCounts.global, 0);
    // India stratum gets protected quota (22% of 20 = 4) despite 250x lower raw scan count than France!
    const indianSelected = ranked.items.filter((i) => i.countries.includes('india'));
    assert.ok(indianSelected.length >= 4, `Expected >=4 Indian items, got ${indianSelected.length}`);
    // Top Indian item gets calibrated high quality_score
    assert.ok(indianSelected[0].quality_score >= 0.5);
  });
});

describe('CSV stream extraction', () => {
  it('streams tab-separated OFF CSV files and outputs normalized candidates', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oct-packaged-csv-'));
    try {
      const csvPath = join(dir, 'sample.tsv');
      const outPath = join(dir, 'candidates.jsonl.gz');
      const headers = [
        'code', 'product_name', 'brands', 'brands_tags', 'quantity', 'product_quantity',
        'serving_size', 'serving_quantity', 'unique_scans_n', 'countries_tags',
        'categories_tags', 'completeness', 'no_nutrition_data',
        'energy-kcal_100g', 'proteins_100g', 'carbohydrates_100g', 'fat_100g', 'sugars_100g', 'sodium_100g',
      ];
      const rows = [
        [
          '9002490100070', 'Red Bull Energy Drink', 'Red Bull', 'en:red-bull', '250 ml', '250',
          '250 ml', '250', '500', 'en:india,en:united-states', 'en:energy-drinks', '0.9', '',
          '45', '0', '11', '0', '11', '0.04',
        ],
        [
          '123', 'Too short code', 'Test', '', '', '', '', '', '100', 'en:india', '', '0.5', '',
          '100', '2', '20', '1', '', '',
        ],
      ];
      await writeFile(csvPath, [headers.join('\t'), ...rows.map((r) => r.join('\t'))].join('\n'), 'utf8');
      const res = await extractFromCsv({ csvSource: csvPath, outPath, log: () => {} });
      assert.equal(res.totalScanned, 2);
      assert.equal(res.rowsWritten, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('End-to-end Parquet extraction & .octpack.sqlite compilation', () => {
  it('extracts from a Parquet file via DuckDB, compiles a validated schema-v2 pack, and supports FTS + barcode lookup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oct-packaged-test-'));
    try {
      const parquetPath = join(dir, 'sample.parquet');
      const candidatesPath = join(dir, 'candidates.jsonl.gz');
      const packPath = join(dir, 'everyday-packaged.octpack.sqlite');
      const reportPath = join(dir, 'report.json');

      // Generate a real Parquet file matching Hugging Face food.parquet's nested schema using DuckDB!
      const { DuckDBInstance } = await import('@duckdb/node-api');
      const inst = await DuckDBInstance.create(':memory:');
      const conn = await inst.connect();
      try {
        await conn.run(`
          COPY (
            SELECT * FROM (VALUES
              (
                '9002490100070',
                [{'lang': 'en', 'text': 'Red Bull Energy Drink 250ml'}, {'lang': 'de', 'text': 'Red Bull Energydrink'}],
                'Red Bull, Red Bull GmbH',
                ['en:red-bull'],
                '250 ml', '250', 'ml', '1 can (250 ml)', '250', '100ml', 'en', 0.92::FLOAT, 15000, 25000,
                ['en:united-states', 'en:india', 'en:united-kingdom', 'en:germany'],
                ['en:beverages', 'en:energy-drinks'],
                false,
                [
                  {'name': 'energy-kcal', '100g': 45.0::FLOAT, 'serving': 112.5::FLOAT, 'unit': 'kcal'},
                  {'name': 'proteins', '100g': 0.0::FLOAT, 'serving': 0.0::FLOAT, 'unit': 'g'},
                  {'name': 'carbohydrates', '100g': 11.0::FLOAT, 'serving': 27.5::FLOAT, 'unit': 'g'},
                  {'name': 'fat', '100g': 0.0::FLOAT, 'serving': 0.0::FLOAT, 'unit': 'g'},
                  {'name': 'sugars', '100g': 11.0::FLOAT, 'serving': 27.5::FLOAT, 'unit': 'g'},
                  {'name': 'sodium', '100g': 0.04::FLOAT, 'serving': 0.1::FLOAT, 'unit': 'g'}
                ]
              ),
              (
                '611269991000',
                [{'lang': 'en', 'text': 'Red Bull Energy Drink 355 ml'}],
                'Red Bull',
                ['en:red-bull'],
                '355 ml', '355', 'ml', '1 can (355 ml)', '355', '100ml', 'en', 0.90::FLOAT, 9000, 14000,
                ['en:united-states', 'en:canada'],
                ['en:beverages', 'en:energy-drinks'],
                false,
                [
                  {'name': 'energy-kcal', '100g': 46.0::FLOAT, 'serving': 163.0::FLOAT, 'unit': 'kcal'},
                  {'name': 'proteins', '100g': 0.0::FLOAT, 'serving': 0.0::FLOAT, 'unit': 'g'},
                  {'name': 'carbohydrates', '100g': 11.0::FLOAT, 'serving': 39.0::FLOAT, 'unit': 'g'},
                  {'name': 'fat', '100g': 0.0::FLOAT, 'serving': 0.0::FLOAT, 'unit': 'g'}
                ]
              ),
              (
                '070847811169',
                [{'lang': 'en', 'text': 'Monster Energy'}],
                'Monster Energy',
                ['en:monster-energy'],
                '473 ml', '473', 'ml', '1 can (473 ml)', '473', '100ml', 'en', 0.88::FLOAT, 11000, 18000,
                ['en:united-states', 'en:united-kingdom', 'en:india'],
                ['en:beverages', 'en:energy-drinks'],
                false,
                [
                  {'name': 'energy-kcal', '100g': 47.0::FLOAT, 'serving': 222.0::FLOAT, 'unit': 'kcal'},
                  {'name': 'proteins', '100g': 0.0::FLOAT, 'serving': 0.0::FLOAT, 'unit': 'g'},
                  {'name': 'carbohydrates', '100g': 11.4::FLOAT, 'serving': 54.0::FLOAT, 'unit': 'g'},
                  {'name': 'fat', '100g': 0.0::FLOAT, 'serving': 0.0::FLOAT, 'unit': 'g'},
                  {'name': 'sugars', '100g': 11.0::FLOAT, 'serving': 52.0::FLOAT, 'unit': 'g'}
                ]
              ),
              (
                '8901058851496',
                [{'lang': 'en', 'text': 'Maggi 2-Minute Masala Noodles'}],
                'Maggi, Nestle India',
                ['en:maggi'],
                '70 g', '70', 'g', '1 pack (70 g)', '70', '100g', 'en', 0.85::FLOAT, 2, 4,
                ['en:india'],
                ['en:instant-noodles'],
                false,
                [
                  {'name': 'energy-kcal', '100g': 427.0::FLOAT, 'serving': 299.0::FLOAT, 'unit': 'kcal'},
                  {'name': 'proteins', '100g': 8.2::FLOAT, 'serving': 5.7::FLOAT, 'unit': 'g'},
                  {'name': 'carbohydrates', '100g': 63.5::FLOAT, 'serving': 44.5::FLOAT, 'unit': 'g'},
                  {'name': 'fat', '100g': 15.7::FLOAT, 'serving': 11.0::FLOAT, 'unit': 'g'},
                  {'name': 'fiber', '100g': 3.6::FLOAT, 'serving': 2.5::FLOAT, 'unit': 'g'},
                  {'name': 'sodium', '100g': 1.18::FLOAT, 'serving': 0.83::FLOAT, 'unit': 'g'}
                ]
              )
            ) AS t(
              code, product_name, brands, brands_tags, quantity, product_quantity, product_quantity_unit,
              serving_size, serving_quantity, nutrition_data_per, lang, completeness, unique_scans_n, scans_n,
              countries_tags, categories_tags, no_nutrition_data, nutriments
            )
          ) TO '${parquetPath.replace(/'/g, "''")}' (FORMAT PARQUET);
        `);
      } finally {
        conn.closeSync();
        inst.closeSync();
      }

      const extracted = await extractFromParquet({
        parquetSource: parquetPath,
        outPath: candidatesPath,
        minGlobalScans: 3,
        minRegionalScans: 1,
        log: () => {},
      });
      assert.equal(extracted.rowsWritten, 4);

      const report = await buildPackagedPack({
        inputPath: candidatesPath,
        outPath: packPath,
        reportPath,
        limit: 100,
        log: () => {},
      });

      assert.equal(report.validation.valid, true);
      assert.equal(report.counts.final_foods, 3); // 2 Red Bulls merged + Monster + Maggi
      assert.equal(report.counts.final_barcodes, 4); // All 4 barcodes preserved!
      assert.equal(report.smoke_checks['red bull'].length, 1);
      assert.equal(report.smoke_checks['monster energy'].length, 1);
      assert.equal(report.smoke_checks['maggi'].length, 1);

      // Verify SQLite FTS5 search and barcode table directly
      const db = new DatabaseSync(packPath, { readOnly: true });
      try {
        const meta = db.prepare('SELECT pack_id, kind, license, schema_version, food_count FROM pack_meta').get();
        assert.equal(meta.pack_id, 'everyday-packaged');
        assert.equal(meta.kind, 'branded');
        assert.equal(meta.license, 'ODbL-1.0');
        assert.equal(meta.schema_version, 2);
        assert.equal(meta.food_count, 3);

        const ftsHits = db.prepare(`
          SELECT f.name, f.brand, f.basis, f.kcal
          FROM foods_fts ft JOIN foods f ON f.id = ft.food_id
          WHERE foods_fts MATCH '"red" AND "bull"'
        `).all();
        assert.equal(ftsHits.length, 1);
        assert.equal(ftsHits[0].name, 'Red Bull Energy Drink');

        const upcHit = db.prepare(`
          SELECT f.name FROM food_barcodes b JOIN foods f ON f.id = b.food_id
          WHERE b.gtin14 = '00611269991000'
        `).get();
        assert.equal(upcHit?.name, 'Red Bull Energy Drink');
      } finally {
        db.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
