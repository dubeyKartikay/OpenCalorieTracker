import { normalizeGtin14 } from '../../pack-builder/src/barcode.ts';
import { cleanText } from './normalize.mjs';

function parsePositiveNumber(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null;
  const s = String(raw).trim().replace(',', '.');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Round weights/volumes cleanly: integers for >= 20, one decimal for smaller values. */
export function roundMeasure(value) {
  if (value === null || !Number.isFinite(value) || value <= 0) return null;
  return value >= 20 ? Math.round(value) : Math.round(value * 10) / 10;
}

function toGramsOrMl(amount, unit) {
  const u = (unit ?? '').toLowerCase().trim();
  if (!amount || amount <= 0) return { grams: null, ml: null };
  if (u === 'g' || u === 'gr' || u === 'gm' || u === 'gram' || u === 'grams') return { grams: roundMeasure(amount), ml: null };
  if (u === 'kg') return { grams: roundMeasure(amount * 1000), ml: null };
  if (u === 'mg') return { grams: roundMeasure(amount / 1000), ml: null };
  if (u === 'oz' || u === 'fl oz') {
    return u === 'fl oz'
      ? { grams: null, ml: roundMeasure(amount * 29.5735) }
      : { grams: roundMeasure(amount * 28.3495), ml: null };
  }
  if (u === 'ml') return { grams: null, ml: roundMeasure(amount) };
  if (u === 'cl') return { grams: null, ml: roundMeasure(amount * 10) };
  if (u === 'dl') return { grams: null, ml: roundMeasure(amount * 100) };
  if (u === 'l' || u === 'lt' || u === 'liter' || u === 'litre') return { grams: null, ml: roundMeasure(amount * 1000) };
  return { grams: null, ml: null };
}

function parseMeasureFromText(rawText) {
  const text = cleanText(rawText);
  if (!text) return null;

  const multiMatch = /\b\d+\s*[x×*]\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gr|gm|ml|cl|dl|l|fl\s*oz|oz)\b/i.exec(text);
  if (multiMatch) {
    const amount = parsePositiveNumber(multiMatch[1]);
    const unit = multiMatch[2].replace(/\s+/g, ' ').toLowerCase();
    const converted = toGramsOrMl(amount, unit);
    if (converted.grams !== null || converted.ml !== null) {
      return { ...converted, isMultipackUnit: true };
    }
  }

  const singleMatch = /(?:^|[^\d.])(\d+(?:[.,]\d+)?)\s*(kg|g|gr|gm|grams?|ml|cl|dl|l|fl\s*oz|oz)\b/i.exec(text);
  if (!singleMatch) return null;
  const amount = parsePositiveNumber(singleMatch[1]);
  const unit = singleMatch[2].replace(/\s+/g, ' ').toLowerCase();
  const converted = toGramsOrMl(amount, unit);
  if (converted.grams === null && converted.ml === null) return null;
  return { ...converted, isMultipackUnit: false };
}

function formatSize(grams, ml) {
  if (ml !== null) {
    const rounded = roundMeasure(ml);
    return rounded >= 1000 && rounded % 1000 === 0
      ? `${rounded / 1000} L`
      : `${rounded} ml`;
  }
  const rounded = roundMeasure(grams);
  return `${rounded} g`;
}

function formatUnitSize(grams, ml, kindHint) {
  const sizeText = formatSize(grams, ml);
  if (ml !== null) {
    if (kindHint === 'can') return `1 can (${sizeText})`;
    if (kindHint === 'bottle') return `1 bottle (${sizeText})`;
    if (kindHint === 'pack') return `1 pack (${sizeText})`;
    return `1 serving (${sizeText})`;
  }
  if (kindHint === 'bar') return `1 bar (${sizeText})`;
  if (kindHint === 'pack') return `1 pack (${sizeText})`;
  return `1 serving (${sizeText})`;
}

function inferContainerHint(basis, grams, ml, name, category) {
  const text = `${name ?? ''} ${category ?? ''}`.toLowerCase();
  if (ml !== null || basis === 'per_100ml') {
    if (/\b(?:energy drink|red bull|monster|soda|cola|beer|lager|can)\b/.test(text) && (ml ?? 0) <= 568) {
      return 'can';
    }
    if ((ml ?? 0) >= 200 && (ml ?? 0) <= 2000) return 'bottle';
    return 'pack';
  }
  if (/\b(?:bar|chocolate|snickers|kitkat|mars|twix|bounty|yogabar|protein bar)\b/.test(text) && (grams ?? 0) <= 120) {
    return 'bar';
  }
  return 'pack';
}

// Machine-generated, fractional, inverted, or verbose/untranslatable serving noise -> standardize cleanly.
const UGLY_SERVING_RE = /\b(?:oza|onz|unt|grm|mlt|serving\(s\)|portion\(s\)|per\s+serving|pour:|colher|galletas?|vaso|cuill[èe]re|bolsa|ración|porzione|porción|drained|approx\.?|about)\b/i;
const FRACTIONAL_NOISE_RE = /^0\.\d+\s+\w+/i;
const INVERTED_SERVING_RE = /^\d+(?:[.,]\d+)?\s*(?:g|gr|gm|ml|cl|l|oz)\s*\(/i;

/** Normalize raw OFF serving_size text into a clean, English user-friendly unit label. */
export function cleanServingLabel(rawLabel, grams, ml, fallbackHint = 'serving') {
  const cleaned = cleanText(rawLabel);
  if (!cleaned || cleaned.length > 48) return formatUnitSize(grams, ml, fallbackHint);

  if (
    UGLY_SERVING_RE.test(cleaned)
    || FRACTIONAL_NOISE_RE.test(cleaned)
    || INVERTED_SERVING_RE.test(cleaned)
    || /^\d+(?:[.,]\d+)?\s*(?:g|gr|gm|grams?|ml|cl|l|kg|oz|fl\s*oz)(?:\s*\(\s*\d+(?:[.,]\d+)?\s*(?:g|ml|oz|fl\s*oz)\s*\))?$/i.test(cleaned)
  ) {
    return formatUnitSize(grams, ml, fallbackHint);
  }

  let normalized = cleaned
    .replace(/\b(\d+)\.0+\b/g, '$1')
    .replace(/\b([A-Z]{3,})\b/g, (m) => m.toLowerCase())
    // Translate common French / Spanish / German serving nouns to clean English
    .replace(/\b(?:tasse|taza)\b/gi, 'cup')
    .replace(/\b(?:tasses|tazas)\b/gi, 'cups')
    .replace(/\b(?:tranche|scheibe)\b/gi, 'slice')
    .replace(/\b(?:tranches|scheiben)\b/gi, 'slices')
    .replace(/\b(?:paquete|paquet|packung)\b/gi, 'pack')
    .replace(/\b(?:bouteille|flasche|botella)\b/gi, 'bottle')
    .replace(/\b(?:canette|dose|lata)\b/gi, 'can')
    .replace(/\b(?:barre|riegel|barra)\b/gi, 'bar')
    .replace(/\b(?:verre|glas)\b/gi, 'glass')
    .replace(/\b(?:unidad|stück|stk)\b/gi, 'piece')
    .replace(/\b(?:unidades)\b/gi, 'pieces')
    .replace(/\b(?:cucharadas?|el)\b/gi, 'tbsp')
    .replace(/\b(?:un|une)\s+/gi, '1 ')
    .replace(/\bCan\b/g, 'can')
    .replace(/\bBottle\b/g, 'bottle')
    .replace(/\bChunks\b/g, 'chunks')
    .replace(/\bPortion\b/g, 'portion')
    .replace(/\bServing\b/g, 'serving')
    .replace(/\b1\s+cookies\b/i, '1 cookie')
    .replace(/\b1\s+biscuits\b/i, '1 biscuit')
    .replace(/\b1\s+pieces\b/i, '1 piece')
    .replace(/\b1\s+slices\b/i, '1 slice')
    .replace(/\b1\s+bars\b/i, '1 bar')
    .replace(/\b1\s+cans\b/i, '1 can')
    .replace(/\b1\s+bottles\b/i, '1 bottle')
    .replace(/\b1\s+cups\b/i, '1 cup')
    .replace(/\(\s*\d+(?:[.,]\d+)?\s*(?:fl\s*oz|oz|ml|g)\s*\)/i, `(${formatSize(grams, ml)})`);

  // If untranslated French/Spanish prepositions remain ("de", "per"), fall back to clean standard label.
  if (/\b(?:de|du|des|la|le|les|con|par|per)\b/i.test(normalized)) {
    return formatUnitSize(grams, ml, fallbackHint);
  }

  // Standardize generic "1 portion (...)" / "2.5 portion (...)" / "1 serve (...)" / "1 unit (...)"
  if (/^\d+(?:\.\d+)?\s*(?:portion|serving|serve|unit)s?\s*\(/i.test(normalized)) {
    return formatUnitSize(grams, ml, fallbackHint);
  }

  return normalized;
}

const SMALL_SERVING_CATEGORIES = new Set([
  'Cooking Oils', 'Butter & Spreads', 'Spreads & Jams', 'Sauces & Condiments',
]);

/**
 * Extract `serving_g`, `serving_ml`, and clean `units` array from OFF fields.
 * Drops redundant 100 g / 100 ml units and guards against whole-jar/bottle weights
 * accidentally entered as a single serving (e.g. 2000g oil = 17,680 kcal).
 */
export function extractServingAndUnits(row, basis, displayName, category, kcalPer100 = null) {
  let serving_g = null;
  let serving_ml = null;
  const units = [];

  const isOilOrHighFat = SMALL_SERVING_CATEGORIES.has(category) || /\boil\b|\bghee\b/i.test(displayName ?? '');
  const maxServingG = isOilOrHighFat ? 100 : 500;
  const maxServingMl = isOilOrHighFat ? 100 : 750;
  const servingWithinCalorieCap = (amount) => {
    if (amount === null || kcalPer100 === null || kcalPer100 <= 0) return true;
    return (amount * kcalPer100) / 100 <= 1200;
  };

  const isNearExisting = (g, m) => units.some((u) => {
    if (g !== null && u.grams !== null) {
      return Math.abs(u.grams - g) <= Math.max(2, g * 0.03);
    }
    if (m !== null && u.ml !== null) {
      return Math.abs(u.ml - m) <= Math.max(2, m * 0.03);
    }
    return false;
  });

  const addUnit = (label, grams, ml) => {
    const g = grams !== null && grams >= 2 && grams <= 5000 ? roundMeasure(grams) : null;
    const m = ml !== null && ml >= 5 && ml <= 5000 ? roundMeasure(ml) : null;
    if (g === null && m === null) return;
    if (basis === 'per_100g' && g === null) return;
    if (basis === 'per_100ml' && m === null) return;
    if (basis === 'per_100g' && g === 100 && /^1\s+(?:serving|portion|pack)\s*\(100\s*g\)$/i.test(label)) return;
    if (basis === 'per_100ml' && m === 100 && /^1\s+(?:serving|portion|pack)\s*\(100\s*ml\)$/i.test(label)) return;
    if (isNearExisting(g, m)) return;
    units.push({ label, grams: g, ml: m });
  };

  // 1. Explicit serving_size / serving_quantity (reject whole-bottle / >1200 kcal serving typos!)
  const parsedServing = parseMeasureFromText(row.serving_size);
  if (parsedServing) {
    if (parsedServing.grams !== null && parsedServing.grams <= maxServingG && servingWithinCalorieCap(parsedServing.grams)) {
      serving_g = roundMeasure(parsedServing.grams);
    }
    if (parsedServing.ml !== null && parsedServing.ml <= maxServingMl && servingWithinCalorieCap(parsedServing.ml)) {
      serving_ml = roundMeasure(parsedServing.ml);
    }
  } else {
    const sq = parsePositiveNumber(row.serving_quantity);
    if (sq !== null) {
      if (basis === 'per_100ml' && sq <= maxServingMl && servingWithinCalorieCap(sq)) serving_ml = roundMeasure(sq);
      else if (basis !== 'per_100ml' && sq <= maxServingG && servingWithinCalorieCap(sq)) serving_g = roundMeasure(sq);
    }
  }

  if (serving_g !== null || serving_ml !== null) {
    const hint = (basis === 'per_100ml' && (serving_ml ?? 0) >= 180)
      ? inferContainerHint(basis, serving_g, serving_ml, displayName, category)
      : 'serving';
    addUnit(cleanServingLabel(row.serving_size, serving_g, serving_ml, hint), serving_g, serving_ml);
  }

  // 2. Single-consume package / can / bottle size
  let pkg = parseMeasureFromText(row.quantity);
  if (!pkg) {
    const pq = parsePositiveNumber(row.product_quantity);
    if (pq !== null) {
      const converted = toGramsOrMl(pq, row.product_quantity_unit || (basis === 'per_100ml' ? 'ml' : 'g'));
      if (converted.grams !== null || converted.ml !== null) {
        pkg = { ...converted, isMultipackUnit: false };
      }
    }
  }

  if (pkg) {
    const singleConsumeLimit = basis === 'per_100ml' ? (isOilOrHighFat ? 100 : 1000) : (isOilOrHighFat ? 100 : 250);
    const size = pkg.ml ?? pkg.grams ?? 0;
    if (size >= 5 && size <= singleConsumeLimit) {
      const hint = inferContainerHint(basis, pkg.grams, pkg.ml, displayName, category);
      addUnit(formatUnitSize(pkg.grams, pkg.ml, hint), pkg.grams, pkg.ml);
      if (serving_g === null && serving_ml === null) {
        if (basis === 'per_100ml' && pkg.ml !== null && pkg.ml <= Math.min(600, maxServingMl) && servingWithinCalorieCap(pkg.ml)) {
          serving_ml = roundMeasure(pkg.ml);
        } else if (basis === 'per_100g' && pkg.grams !== null && pkg.grams <= Math.min(120, maxServingG) && servingWithinCalorieCap(pkg.grams)) {
          serving_g = roundMeasure(pkg.grams);
        }
      }
    }
  }

  if (basis === 'per_100g') serving_ml = null;
  if (basis === 'per_100ml') serving_g = null;

  return { serving_g, serving_ml, units };
}

/**
 * Validate and classify an OFF barcode string into `{ raw_code, symbology, gtin14 }`,
 * or return `null` if invalid/corrupted (so crowdsourced typos never break pack builds).
 */
export function parseValidBarcode(rawCode) {
  if (typeof rawCode !== 'string') return null;
  const code = rawCode.trim();
  if (!/^\d{8,14}$/.test(code)) return null;

  const candidates = [];
  if (code.length === 13) candidates.push('EAN-13');
  else if (code.length === 12) candidates.push('UPC-A');
  else if (code.length === 8) candidates.push('EAN-8', 'UPC-E');
  else if (code.length === 14) candidates.push('GTIN-14');
  else return null;

  for (const symbology of candidates) {
    try {
      const gtin14 = normalizeGtin14(code, symbology);
      if (gtin14) return { raw_code: code, symbology, gtin14 };
    } catch {
      // Invalid check digit or non-expandable UPC-E; try next candidate or skip.
    }
  }
  return null;
}
