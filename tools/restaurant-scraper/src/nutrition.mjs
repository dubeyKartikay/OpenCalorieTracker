const NUM = String.raw`(\d+(?:[.,]\d+)?)`;

const ENERGY_PATTERNS = [
  new RegExp(String.raw`${NUM}\s*(?:kcal|k\.?\s*cal)\b`, 'i'),
  new RegExp(String.raw`${NUM}\s*calories?\b`, 'i'),
  new RegExp(String.raw`energy\s*\(kcal\)\s*[-:]?\s*${NUM}`, 'i'),
  new RegExp(String.raw`energy\s*[-:]\s*${NUM}`, 'i'),
  new RegExp(String.raw`calorie[s]?\s*[-:]?\s*${NUM}`, 'i'),
  new RegExp(String.raw`kcal\s*[-:]?\s*${NUM}`, 'i'),
];

const KJ_PATTERN = new RegExp(String.raw`${NUM}\s*kj\b`, 'i');

const FIELD_PATTERNS = {
  protein_g: [
    new RegExp(String.raw`proteins?\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}\s*(?:g|gm|gms|grams?)?`, 'i'),
    new RegExp(String.raw`protein-grams\/miligrams\s*${NUM}`, 'i'),
  ],
  carbs_g: [
    new RegExp(String.raw`carbohydrates?\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}\s*(?:g|gm|grams?)?`, 'i'),
    new RegExp(String.raw`carbs?\s*[-:]?\s*${NUM}`, 'i'),
    new RegExp(String.raw`carbohydrate-grams\/miligrams\s*${NUM}`, 'i'),
  ],
  fat_g: [
    new RegExp(String.raw`total\s+fats?\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}\s*(?:g|gm|grams?)?`, 'i'),
    new RegExp(String.raw`(?<!sat\s)(?<!saturated\s)fats?\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}\s*(?:g|gm|grams?)?`, 'i'),
    new RegExp(String.raw`fat-grams\/miligrams\s*-?\s*${NUM}`, 'i'),
  ],
  sat_fat_g: [
    new RegExp(String.raw`saturated\s+fats?\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}`, 'i'),
    new RegExp(String.raw`sat\.?\s*fats?\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}`, 'i'),
  ],
  trans_fat_g: [
    new RegExp(String.raw`trans\s*fats?\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}`, 'i'),
  ],
  added_sugar_g: [
    new RegExp(String.raw`added\s+sugars?\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}`, 'i'),
  ],
  sugar_g: [
    new RegExp(String.raw`total\s+sugars?\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}`, 'i'),
    new RegExp(String.raw`(?<!added\s)sugars?\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}`, 'i'),
  ],
  fibre_g: [
    new RegExp(String.raw`dietary\s+fib(?:re|er)\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}`, 'i'),
    new RegExp(String.raw`fib(?:re|er)\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}`, 'i'),
  ],
  sodium_mg: [
    new RegExp(String.raw`sodium\s*(?:\(mg\))?\s*[-:]?\s*${NUM}\s*(mg|g)?`, 'i'),
  ],
  cholesterol_mg: [
    new RegExp(String.raw`cholesterol\s*[-:]?\s*${NUM}\s*(mg)?`, 'i'),
  ],
};

const SERVING_PATTERNS = [
  new RegExp(String.raw`^\s*${NUM}\s*(ml|g|gm|gms|grams?)\b`, 'i'),
  new RegExp(String.raw`\|\s*${NUM}\s*(ml|g|gm|gms|grams?)\s*\|`, 'i'),
  new RegExp(String.raw`per\s+serve\s+size\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}\s*(g|gm|gms|grams?|ml|kg)?`, 'i'),
  new RegExp(String.raw`serving\s+size\s*(?:\([^)]*\))?\s*[-:]?\s*${NUM}\s*(g|gm|gms|grams?|ml|kg)?`, 'i'),
  new RegExp(String.raw`serve\s+\d+(?:\s*[-–]\s*\d+)?\s*\(\s*${NUM}\s*(g|gm|gms|grams?|ml)\s*\)`, 'i'),
  new RegExp(String.raw`size\s*[-:]\s*${NUM}\s*(g|gm|gms|grams?|ml)`, 'i'),
  new RegExp(String.raw`serves?\s+\d+(?:\s*[-–]\s*\d+)?\s*\|\s*${NUM}\s*(g|gm|gms|grams?|kg)`, 'i'),
  new RegExp(String.raw`\|\s*${NUM}\s*(g|gm|gms|grams?)\s*(?:\||$|\))`, 'i'),
  new RegExp(String.raw`\(${NUM}\s*(g|gm|gms|grams?|ml)\)`, 'i'),
  new RegExp(String.raw`\(${NUM}\s*(g|gm|gms|grams?|ml)\b`, 'i'),
];

const ALLERGEN_PATTERNS = [
  /allergens?\s*[:\-]\s*([^|;]+)/i,
  /contains?\s*[:\-]\s*([^|;]+)/i,
  /(?:contains|allergens?)\s+([a-z ,&/]+?)(?:\.|$|\|)/i,
];

export function normalizeText(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/(\d)\.\s+(\d)/g, '$1.$2')
    .replace(/\s+/g, ' ')
    .trim();
}

export function toNumber(raw) {
  if (raw === null || raw === undefined) return null;
  let value = String(raw).trim();
  if (!value) return null;
  if (/^\d{1,3}(,\d{3})+$/.test(value)) value = value.replace(/,/g, '');
  else value = value.replace(',', '.');
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function firstMatch(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match;
  }
  return null;
}

function parseField(text, patterns) {
  const match = firstMatch(text, patterns);
  if (!match) return null;
  return toNumber(match[1]);
}

export function parseAllergens(text) {
  const normalized = normalizeText(text);
  for (const pattern of ALLERGEN_PATTERNS) {
    const match = normalized.match(pattern);
    if (!match) continue;
    const raw = match[1]
      .replace(/\.{2,}.*$/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[-:,\s]+|[-:,\s)]+$/g, '');
    if (raw.length < 3) continue;
    const lower = raw.toLowerCase();
    const found = [];
    const map = [
      ['gluten', /gluten|wheat|barley|rye/],
      ['milk', /milk|dairy|cheese|butter|cream/],
      ['egg', /\begg/],
      ['soy', /soy|soya/],
      ['peanut', /peanut|groundnut/],
      ['tree_nuts', /nut|almond|cashew|pista|walnut|hazelnut/],
      ['sesame', /sesame|til\b/],
      ['mustard', /mustard/],
      ['celery', /celery/],
      ['fish', /\bfish\b/],
      ['crustacean', /prawn|shrimp|crab|crustacean/],
      ['sulphites', /sulphite|sulfite/],
    ];
    for (const [name, pattern] of map) {
      if (pattern.test(lower) && !found.includes(name)) found.push(name);
    }
    return { raw, normalized: found };
  }
  return null;
}

function parseServing(text) {
  for (const pattern of SERVING_PATTERNS) {
    const match = text.match(pattern);
    if (!match) continue;
    const amount = toNumber(match[1]);
    const unit = (match[2] ?? '').toLowerCase();
    if (amount === null) continue;
    const grams = unit === 'kg' ? amount * 1000
      : ['g', 'gm', 'gms', 'gram', 'grams'].includes(unit) ? amount : null;
    return {
      description: `${match[1]}${match[2] ? ` ${match[2]}` : ''}`.trim(),
      grams,
      millilitres: unit === 'ml' ? amount : null,
      unitAmbiguous: !unit,
    };
  }
  return { description: null, grams: null, millilitres: null, unitAmbiguous: false };
}

function detectBasis(text) {
  return /per\s*100\s*(?:g|grams?)\b/i.test(text) ? 'per_100g' : 'per_serve';
}

export function parseNutrition(input) {
  const text = normalizeText(input);
  if (!text) {
    return { fields: emptyFields(), flags: ['empty_text'], confidence: 'low' };
  }

  let kcal = parseField(text, ENERGY_PATTERNS);
  let kcalSource = kcal === null ? null : 'published';
  const flags = [];

  if (kcal === null) {
    const kj = parseField(text, [KJ_PATTERN]);
    if (kj !== null) {
      kcal = Math.round((kj / 4.184) * 10) / 10;
      kcalSource = 'converted_from_kj';
      flags.push('kcal_converted_from_kj');
    }
  }

  const energyValues = text.match(/(\d+(?:[.,]\d+)?)\s*(?:kcal|k\.?\s*cal)\b/gi) ?? [];
  if (energyValues.length > 1) flags.push('multiple_serving_variants');

  const fields = {
    kcal,
    protein_g: parseField(text, FIELD_PATTERNS.protein_g),
    carbs_g: parseField(text, FIELD_PATTERNS.carbs_g),
    sugar_g: parseField(text, FIELD_PATTERNS.sugar_g),
    added_sugar_g: parseField(text, FIELD_PATTERNS.added_sugar_g),
    fat_g: parseField(text, FIELD_PATTERNS.fat_g),
    sat_fat_g: parseField(text, FIELD_PATTERNS.sat_fat_g),
    trans_fat_g: parseField(text, FIELD_PATTERNS.trans_fat_g),
    fibre_g: parseField(text, FIELD_PATTERNS.fibre_g),
    sodium_mg: null,
    cholesterol_mg: parseField(text, FIELD_PATTERNS.cholesterol_mg),
  };

  const sodium = firstMatch(text, FIELD_PATTERNS.sodium_mg);
  if (sodium) {
    const value = toNumber(sodium[1]);
    const unit = (sodium[2] ?? 'mg').toLowerCase();
    fields.sodium_mg = value === null ? null : unit === 'g' ? value * 1000 : value;
  }

  const serving = parseServing(text);
  fields.serving_description = serving.description;
  fields.serving_grams = serving.grams;

  if (kcal === null && fields.protein_g !== null && fields.carbs_g !== null && fields.fat_g !== null) {
    fields.kcal = Math.round((4 * fields.protein_g + 4 * fields.carbs_g + 9 * fields.fat_g) * 10) / 10;
    kcalSource = 'calculated';
    flags.push('kcal_calculated_from_macros');
  }

  let atwater = null;
  if (fields.kcal !== null && fields.protein_g !== null && fields.carbs_g !== null && fields.fat_g !== null) {
    const calculated = 4 * fields.protein_g + 4 * fields.carbs_g + 9 * fields.fat_g;
    const delta = fields.kcal - calculated;
    const deltaPct = fields.kcal > 0 ? (delta / fields.kcal) * 100 : null;
    const consistent = Math.abs(delta) <= Math.max(80, Math.abs(fields.kcal) * 0.25);
    atwater = { calculated: Math.round(calculated * 10) / 10, delta_pct: Math.round(deltaPct * 10) / 10, consistent };
    if (!consistent) flags.push(`atwater_mismatch:${atwater.delta_pct}%`);
  }

  const basis = detectBasis(text);
  if (basis === 'per_100g') flags.push('basis_per_100g');

  if (serving.unitAmbiguous) {
    flags.push('serving_unit_ambiguous');
  }

  const macroCount = [fields.protein_g, fields.carbs_g, fields.fat_g].filter(value => value !== null).length;
  let confidence = 'low';
  if (fields.kcal !== null && macroCount === 3) confidence = 'high';
  else if (fields.kcal !== null && macroCount >= 1) confidence = 'medium';

  return {
    fields: {
      ...fields,
      kcal_source: kcalSource,
      basis,
      allergens: parseAllergens(text),
      atwater,
    },
    flags,
    confidence,
  };
}

function emptyFields() {
  return {
    kcal: null, protein_g: null, carbs_g: null, sugar_g: null, added_sugar_g: null,
    fat_g: null, sat_fat_g: null, trans_fat_g: null, fibre_g: null, sodium_mg: null,
    cholesterol_mg: null, serving_description: null, serving_grams: null,
    kcal_source: null, basis: null, allergens: null, atwater: null,
  };
}

export function hasNutrition(parsed) {
  return parsed?.fields?.kcal !== null && parsed?.fields?.kcal !== undefined;
}

