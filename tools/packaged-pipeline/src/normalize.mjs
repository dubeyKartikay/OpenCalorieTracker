import { normalizeExactKey } from '../../pack-builder/src/vocab.ts';

// Only strip true legal/corporate entity suffixes (never geographic words like "France" that break "Reflets de France").
const CORPORATE_SUFFIX_RE = /\b(?:gmbh|ag|s\.?a\.?s?\.?|s\.?r\.?l\.?|s\.?l\.?|s\.?p\.?a\.?|b\.?v\.?|n\.?v\.?|k\.?g\.?|ltd\.?|limited|pvt\.?\s*ltd\.?|private\s+limited|inc\.?|incorporated|corp\.?|corporation|llc|l\.?l\.?c\.?|plc|pty\.?\s*ltd\.?|india\s+pvt\.?\s*ltd\.?|polska\s+spółka.*|spółka\s+z\s+ograniczoną.*|sp\.?\s*z\s*o\.?\s*o\.?|societe\s+des\s+produits|société\s+des\s+produits|technical\s+services|belux|bereich\s+\S+|nahrungsmittel|international|foods?\s+ltd\.?)\b\.?/gi;

const BRAND_NOISE_TAIL_RE = /\s*(?:is\s+sold\s+by\b.*|-\s*a\s+division\s+of\b.*|\(\s*[^)]{15,}\s*\)|–\s*agricultural\b.*)$/i;

const PRICE_TAG_RE = /(?:^|\s)(?:₹\s*\d+|\brs\.?\s*\d+|\d+\s*rs\.?\b|\bmrp\s*₹?\s*\d+)(?=$|\s|[,;)\]-])/gi;

const EMOJI_RE = /\p{Extended_Pictographic}|\uFE0F|\u200D/gu;
const EMBEDDED_BARCODE_RE = /\b\d{8,14}\b/g;
const VANDALISM_RE = /\b(?:do not add|stop editing|bullshit|moron|idiot|fuck|shit|spam|delete this|barcode is for|wrong barcode|test product|asdf)\b/i;
const PET_PACK_PREFIX_RE = /^(?:pet\s+(?:\d+(?:[.,]\d+)?\s*(?:l|ltr|ml)\s+)?)/i;
const PET_PACK_INLINE_RE = /\bpet\s+\d+(?:[.,]\d+)?\s*(?:l|ltr|ml)\b|\b\d+(?:[.,]\d+)?\s*ltr\b/gi;
const NON_FOOD_NAME_RE = /\b(?:dog\s+food|cat\s+food|pet\s+food|puppy\s+food|kitten\s+food|kibble|infant\s+formula|baby\s+formula|follow-on\s+milk|fish\s+oil\s+capsules?|softgels?|toothpaste|shampoo|mouthwash|detergent|dish\s+soap|body\s+wash)\b/i;

const CANONICAL_BRAND_MAP = new Map([
  ['coca cola', 'Coca-Cola'],
  ['coke', 'Coca-Cola'],
  ['pepsi co', 'Pepsi'],
  ['pepsico', 'Pepsi'],
  ['lays', "Lay's"],
  ['lay s', "Lay's"],
  ['kelloggs', "Kellogg's"],
  ['kellogg s', "Kellogg's"],
  ['hellmanns', "Hellmann's"],
  ['hellmann s', "Hellmann's"],
  ['hellman s', "Hellmann's"],
  ['haldirams', "Haldiram's"],
  ['haldiram s', "Haldiram's"],
  ['nestle', 'Nestlé'],
  ['kit kat', 'KitKat'],
  ['kitkat', 'KitKat'],
  ['muscleblaze', 'MuscleBlaze'],
  ['redbull', 'Red Bull'],
  ['red bull', 'Red Bull'],
  ['monster', 'Monster Energy'],
  ['monster energy', 'Monster Energy'],
  ['m m s', "M&M's"],
  ['mms', "M&M's"],
  ['7 up', '7UP'],
  ['7up', '7UP'],
  ['dr august oetker', 'Dr. Oetker'],
  ['cmi', 'Carrefour'],
]);

export const GENERIC_PRODUCT_NAMES = new Set([
  'energy drink', 'original', 'classic', 'regular', 'zero', 'zero sugar', 'sugar free', 'sugarfree',
  'diet', 'light', 'max', 'ultra', 'cola', 'soda', 'lemonade', 'tonic water', 'ginger ale',
  'sparkling water', 'mineral water', 'water', 'iced tea', 'green tea', 'black tea', 'tea', 'coffee',
  'cold coffee', 'iced coffee', 'orange juice', 'apple juice', 'mango juice', 'mixed fruit juice', 'juice',
  'milk', 'whole milk', 'skim milk', 'toned milk', 'full cream milk', 'chocolate milk', 'almond milk',
  'oat milk', 'soy milk', 'coconut milk', 'buttermilk', 'lassi', 'curd', 'dahi', 'yogurt', 'yoghurt',
  'greek yogurt', 'greek yoghurt', 'butter', 'salted butter', 'unsalted butter', 'ghee', 'paneer',
  'cheese', 'cheddar', 'cheddar cheese', 'mozzarella', 'cream cheese', 'cheese slices', 'cheese spread',
  'ice cream', 'vanilla ice cream', 'chocolate ice cream',
  'potato chips', 'chips', 'crisps', 'tortilla chips', 'nachos', 'popcorn', 'pretzels', 'crackers',
  'biscuits', 'cookies', 'chocolate chip cookies', 'wafers', 'rusk', 'namkeen', 'bhujia', 'mixture',
  'chocolate', 'milk chocolate', 'dark chocolate', 'white chocolate', 'candy', 'gummies', 'mints',
  'protein bar', 'energy bar', 'granola bar', 'cereal bar', 'whey protein', 'whey', 'protein powder', 'protein shake',
  'oats', 'rolled oats', 'instant oats', 'muesli', 'granola', 'corn flakes', 'cornflakes', 'cereal',
  'bread', 'white bread', 'brown bread', 'whole wheat bread', 'multigrain bread', 'buns', 'tortillas',
  'noodles', 'instant noodles', 'ramen', 'pasta', 'spaghetti', 'penne', 'macaroni', 'vermicelli',
  'peanut butter', 'almond butter', 'jam', 'honey', 'ketchup', 'tomato ketchup', 'mayonnaise', 'mayo',
  'mustard', 'hot sauce', 'soy sauce', 'pasta sauce', 'pizza sauce', 'salsa', 'hummus', 'dip',
  'olive oil', 'extra virgin olive oil', 'sunflower oil', 'coconut oil', 'mustard oil',
  'soup', 'tomato soup', 'baked beans', 'beans', 'sweet corn', 'tuna', 'tofu', 'sausages', 'bacon', 'ham',
  'beer', 'lager', 'ale', 'ipa', 'cider',
]);

const KNOWN_ACRONYMS = new Set([
  'KFC', 'ITC', 'MTR', 'MDH', 'BBQ', 'IPA', 'UHT', 'XXL', 'XL', 'USA', 'UK', 'EU',
  '7UP', 'A2', 'B12', 'PH', 'ON', 'BSN', 'MB', 'GNC', 'MSG', 'IGP', 'BIO',
]);

const LOWER_CONNECTORS = new Set(['and', 'or', 'of', 'with', 'in', 'the', 'a', 'an', 'for', 'to', 'de', 'du', 'la', 'le', 'et', 'al', 'con', 'di']);

function decodeHtmlEntities(input) {
  let s = input.replace(/\\+(&(?:#\d+|#x[0-9a-f]+|[a-z]+);?)/gi, '$1');
  // Decode up to 4 nested layers (handles "&amp;amp;amp;amp;" in OFF!)
  for (let i = 0; i < 4; i++) {
    const next = s
      .replace(/&amp;/gi, '&')
      .replace(/&quot;?/gi, '"')
      .replace(/&apos;?/gi, "'")
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&#0*39;?/g, "'")
      .replace(/&#8217;?/g, "'")
      .replace(/&#8216;?/g, "'")
      .replace(/&#8220;?/g, '"')
      .replace(/&#8221;?/g, '"')
      .replace(/&#(\d+);?/g, (_, num) => {
        const cp = Number(num);
        return cp >= 32 && cp <= 126 ? String.fromCharCode(cp) : '';
      });
    if (next === s) break;
    s = next;
  }
  return s;
}

/** Clean whitespace, HTML entities, control chars, and stray emojis. */
export function cleanText(value) {
  if (typeof value !== 'string') return '';
  return decodeHtmlEntities(value)
    .replace(/[\u0000-\u001F\u007F\uFFFD]+/g, ' ')
    .replace(EMOJI_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleCaseWord(word, isFirst) {
  const bare = word.replace(/[^A-Za-z0-9&]/g, '');
  if (bare && KNOWN_ACRONYMS.has(bare.toUpperCase())) return word.toUpperCase();
  if (/^\d+(?:ml|g|kg|l|oz|kcal|%)$/i.test(word)) return word.toLowerCase();
  if (!isFirst && LOWER_CONNECTORS.has(word.toLowerCase())) return word.toLowerCase();
  return word.replace(/\p{L}+/gu, (seg) => seg[0].toUpperCase() + seg.slice(1).toLowerCase());
}

/**
 * Fix shouting ALL-CAPS strings, all-lowercase strings, and stray ALL-CAPS words
 * while preserving intentional mixed-case brand names (KitKat, Coca-Cola, MuscleBlaze, 7UP).
 */
export function normalizeCase(text) {
  const s = cleanText(text);
  if (!s) return '';
  const letters = s.match(/\p{L}/gu) ?? [];
  if (letters.length < 3) return s;

  const upperCount = (s.match(/\p{Lu}/gu) ?? []).length;
  const lowerCount = (s.match(/\p{Ll}/gu) ?? []).length;

  if (upperCount / letters.length >= 0.85 || lowerCount === letters.length) {
    return s
      .split(' ')
      .map((word, idx) => titleCaseWord(word, idx === 0))
      .join(' ');
  }

  return s
    .split(' ')
    .map((word, idx) => {
      const bare = word.replace(/[^A-Za-z0-9&]/g, '');
      if (bare.length >= 4 && !KNOWN_ACRONYMS.has(bare) && bare === bare.toUpperCase() && /[A-Z]/.test(bare)) {
        return titleCaseWord(word, idx === 0);
      }
      return word;
    })
    .join(' ');
}

function sanitizeRawName(raw) {
  let s = cleanText(raw)
    .replace(PET_PACK_PREFIX_RE, '')
    .replace(PET_PACK_INLINE_RE, ' ')
    .replace(PRICE_TAG_RE, ' ')
    .replace(EMBEDDED_BARCODE_RE, ' ')
    // Strip trailing sentence-style packaging disclaimers ("... Made in Canada with ...")
    .replace(/\.\s+(?:made\s+in|distributed\s+by|imported\s+by|for\s+more|ingredients?:).*$/i, '')
    // Strip trailing non-Latin tag duplicates (e.g., "Salt ملح" -> "Salt")
    .replace(/\s+[\u0600-\u06FF\u0400-\u04FF\u0370-\u03FF\u0E00-\u0E7F\u4E00-\u9FFF]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Fix unmatched parentheses (e.g. "Ferrero)" -> "Ferrero", "Pizza base (" -> "Pizza base")
  const openCount = (s.match(/\(/g) ?? []).length;
  const closeCount = (s.match(/\)/g) ?? []).length;
  if (openCount !== closeCount) {
    s = s.replace(/\([^)]*$/, '').replace(/^[^(]*\)/, '').replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  // Strip surrounding quotation marks and trailing hanging punctuation
  s = s.replace(/^["']+|["']+$/g, '').replace(/[\s,;:–—-]+$/g, '').trim();
  return s;
}

/**
 * Extract the best display name and optional clean aliases from either:
 * - Parquet `product_name`: Array<{ lang: string, text: string }>
 * - JSONL flat fields: `product_name` (string) + optional `product_name_en`
 */
export function extractProductNameAndAliases(row) {
  const candidates = [];

  if (Array.isArray(row.product_name)) {
    for (const item of row.product_name) {
      if (!item || typeof item.text !== 'string') continue;
      const text = sanitizeRawName(item.text);
      if (!text) continue;
      const lang = typeof item.lang === 'string' ? item.lang.toLowerCase().trim() : '';
      candidates.push({ lang, text });
    }
  } else {
    const en = sanitizeRawName(row.product_name_en);
    const main = sanitizeRawName(row.product_name);
    if (en) candidates.push({ lang: 'en', text: en });
    if (main) candidates.push({ lang: cleanText(row.lang).toLowerCase() || 'main', text: main });
  }

  if (candidates.length === 0) return { name: null, aliases: [] };

  const hasLatin = (t) => /[A-Za-z]/.test(t);
  const rankLang = (entry) => {
    if (entry.lang === 'en' && hasLatin(entry.text)) return 0;
    if (entry.lang === 'main' && hasLatin(entry.text)) return 1;
    if (['en-us', 'en-gb', 'en-in'].includes(entry.lang) && hasLatin(entry.text)) return 1;
    if (hasLatin(entry.text)) return 2;
    return 5;
  };

  candidates.sort((a, b) => rankLang(a) - rankLang(b) || a.text.length - b.text.length);
  const chosen = candidates[0];
  const primaryName = normalizeCase(chosen.text);
  const primaryNorm = normalizeExactKey(primaryName);

  // Require >= 90% Latin script letters (keeps all accented Latin languages like French/German/Spanish/Polish
  // while rejecting mixed Cyrillic/Arabic/Greek/Thai regional strings like "Соус Barilla Olive").
  const allLetters = (primaryName.match(/\p{L}/gu) ?? []).length;
  const latinScriptLetters = (primaryName.match(/\p{Script=Latin}/gu) ?? []).length;
  const asciiLatinLetters = (primaryName.match(/[A-Za-z]/g) ?? []).length;
  if (
    !primaryNorm
    || asciiLatinLetters < 2
    || allLetters === 0
    || latinScriptLetters / allLetters < 0.9
    || primaryName.length < 3
    || primaryName.length > 95
  ) {
    return { name: null, aliases: [] };
  }

  // Reject vandalism, non-food items, edit wars, sentence-style ingredient dumps, or junk placeholders.
  if (
    VANDALISM_RE.test(primaryName)
    || NON_FOOD_NAME_RE.test(primaryName)
    || /^\d{6,}$/.test(primaryNorm)
    || /^[-._?/#*!]+$/.test(primaryName)
    || primaryNorm === 'test'
    || primaryNorm === 'unknown'
    || primaryNorm === 'null'
    || (primaryName.length > 75 && /[.!?]\s+/.test(primaryName))
  ) {
    return { name: null, aliases: [] };
  }

  const aliases = [];
  const seenAliasNorm = new Set([primaryNorm]);

  for (const entry of candidates.slice(1)) {
    const cleaned = normalizeCase(entry.text);
    const norm = normalizeExactKey(cleaned);
    if (!norm || seenAliasNorm.has(norm) || cleaned.length < 2 || cleaned.length > 95 || VANDALISM_RE.test(cleaned)) continue;
    seenAliasNorm.add(norm);
    aliases.push({
      alias: cleaned,
      lang: entry.lang && entry.lang !== 'main' ? entry.lang.slice(0, 12) : null,
    });
    if (aliases.length >= 4) break;
  }

  return { name: primaryName, aliases };
}

/**
 * Clean comma-separated OFF `brands` string into a single canonical primary brand.
 * Preserves geographic brand names ("Reflets de France") while stripping legal/corporate noise.
 */
export function extractBrand(brands, brandsTags) {
  const parts = [];
  if (typeof brands === 'string' && brands.trim()) {
    for (const raw of brands.split(/[,;]/)) {
      const trimmed = cleanText(raw);
      if (trimmed) parts.push(trimmed);
    }
  }
  if (parts.length === 0 && Array.isArray(brandsTags)) {
    for (const tag of brandsTags) {
      if (typeof tag !== 'string') continue;
      const stripped = tag.replace(/^[a-z]{2}:/i, '').replace(/-/g, ' ').trim();
      if (stripped) parts.push(stripped);
    }
  }
  if (parts.length === 0) return null;

  const cleanedParts = [];
  const seen = new Set();
  for (const raw of parts) {
    let cleaned = cleanText(raw.replace(BRAND_NOISE_TAIL_RE, '').replace(CORPORATE_SUFFIX_RE, ' ').replace(/[,\-–]+$/g, ''));
    // Strip trailing US city/state location appended after emoji removal (e.g. "Kashi Solana Beach California")
    cleaned = cleaned.replace(/\s+(?:solana beach california|united states|usa)$/i, '').trim();
    const candidate = normalizeCase(cleaned || raw);
    const norm = normalizeExactKey(candidate);
    if (
      !norm
      || /^\d+$/.test(norm)
      || ['unknown', 'none', 'generic', 'no brand', 'undefined', 'null', 'n a', 'na', 'other', 'sans marque', 'marque inconnue'].includes(norm)
    ) continue;
    // Reject single non-U letter junk brands ("D", "V", "G") while keeping real "U" (Système U)
    if (candidate.length === 1 && candidate.toUpperCase() !== 'U') continue;
    // Skip purely non-Latin brands when a clean brand is expected
    if (!/[A-Za-z]/.test(candidate)) continue;
    const canonical = CANONICAL_BRAND_MAP.get(norm) ?? candidate;
    const canonNorm = normalizeExactKey(canonical);
    if (seen.has(canonNorm)) continue;
    seen.add(canonNorm);
    cleanedParts.push(canonical);
  }
  if (cleanedParts.length === 0) return null;

  // Prefer a short clean Latin brand over long corporate names if multiple were supplied
  const primary = cleanedParts.find((b) => /[A-Za-z]/.test(b) && b.length <= 35)
    ?? cleanedParts.find((b) => /[A-Za-z]/.test(b))
    ?? cleanedParts[0];

  return primary.length <= 45 ? primary : primary.slice(0, 45).trim();
}

/**
 * Ensure overly generic headlines ("Energy Drink", "Potato Chips") include their brand
 * so search results are unambiguous and don't trigger duplicate-name demotion.
 */
export function composeDisplayName(rawName, brand) {
  let name = cleanText(rawName)
    .replace(PRICE_TAG_RE, ' ')
    .replace(/^[-–—•:|/]+|[-–—•:|/]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) return null;
  if (!brand) return name;

  const nameNorm = normalizeExactKey(name);
  const brandNorm = normalizeExactKey(brand);
  if (!brandNorm || !nameNorm) return name;

  if (nameNorm === brandNorm) return brand;
  if (` ${nameNorm} `.includes(` ${brandNorm} `)) return name;

  if (GENERIC_PRODUCT_NAMES.has(nameNorm) && brand.length <= 32) {
    const brandWords = brand.split(/[\s-]+/).filter(Boolean);
    const nameWords = name.split(/[\s-]+/).filter(Boolean);
    const lastBrand = brandWords[brandWords.length - 1]?.toLowerCase();
    const firstName = nameWords[0]?.toLowerCase();
    if (lastBrand && firstName && lastBrand === firstName) {
      if (nameWords.length === 1) return brand; // "Coca-Cola" + "Cola" -> "Coca-Cola"
      return `${brand} ${nameWords.slice(1).join(' ')}`;
    }
    return `${brand} ${name}`;
  }

  return name;
}

const CATEGORY_MAP = [
  ['energy-drinks', 'Energy Drinks'],
  ['sodas', 'Soft Drinks'],
  ['carbonated-drinks', 'Soft Drinks'],
  ['colas', 'Soft Drinks'],
  ['soft-drinks', 'Soft Drinks'],
  ['sweetened-beverages', 'Beverages'],
  ['coconut-waters', 'Beverages'],
  ['flavored-waters', 'Beverages'],
  ['fruit-juices', 'Juices & Drinks'],
  ['juices-and-nectars', 'Juices & Drinks'],
  ['iced-teas', 'Tea & Coffee'],
  ['teas', 'Tea & Coffee'],
  ['coffees', 'Tea & Coffee'],
  ['syrups', 'Spreads & Jams'],
  ['chocolate-syrups', 'Spreads & Jams'],
  ['maple-syrups', 'Spreads & Jams'],
  ['waters', 'Water'],
  ['beers', 'Alcoholic Beverages'],
  ['alcoholic-beverages', 'Alcoholic Beverages'],
  ['protein-bars', 'Protein & Nutrition'],
  ['protein-powders', 'Protein & Nutrition'],
  ['sports-drinks', 'Sports & Energy Drinks'],
  ['dietary-supplements', 'Protein & Nutrition'],
  ['potato-crisps', 'Chips & Snacks'],
  ['chips-and-fries', 'Chips & Snacks'],
  ['salty-snacks', 'Chips & Snacks'],
  ['extruded-snacks', 'Chips & Snacks'],
  ['popcorn', 'Chips & Snacks'],
  ['nuts-and-their-products', 'Nuts & Seeds'],
  ['chocolates', 'Chocolate & Candy'],
  ['chocolate-bars', 'Chocolate & Candy'],
  ['candies', 'Chocolate & Candy'],
  ['confectioneries', 'Chocolate & Candy'],
  ['biscuits', 'Biscuits & Cookies'],
  ['cookies', 'Biscuits & Cookies'],
  ['sweet-snacks', 'Sweet Snacks'],
  ['cakes', 'Bakery & Pastries'],
  ['pastries', 'Bakery & Pastries'],
  ['breads', 'Bread & Bakery'],
  ['breakfast-cereals', 'Breakfast Cereals'],
  ['oats', 'Breakfast Cereals'],
  ['yogurts', 'Dairy & Yogurt'],
  ['cheeses', 'Cheese'],
  ['milks', 'Milk & Dairy'],
  ['plant-based-milk-alternatives', 'Plant-Based Milk'],
  ['butters', 'Butter & Spreads'],
  ['ice-creams', 'Ice Cream & Desserts'],
  ['dairy-desserts', 'Ice Cream & Desserts'],
  ['desserts', 'Ice Cream & Desserts'],
  ['spreads', 'Spreads & Jams'],
  ['nut-butters', 'Spreads & Jams'],
  ['instant-noodles', 'Instant Noodles & Pasta'],
  ['noodles', 'Instant Noodles & Pasta'],
  ['pastas', 'Instant Noodles & Pasta'],
  ['sauces', 'Sauces & Condiments'],
  ['condiments', 'Sauces & Condiments'],
  ['ketchup', 'Sauces & Condiments'],
  ['mayonnaises', 'Sauces & Condiments'],
  ['oils', 'Cooking Oils'],
  ['soups', 'Soups & Ready Meals'],
  ['meals', 'Ready Meals'],
  ['pizzas', 'Frozen & Ready Meals'],
  ['frozen-foods', 'Frozen & Ready Meals'],
  ['canned-foods', 'Canned & Pantry'],
  ['meats', 'Meat & Deli'],
  ['seafood', 'Seafood'],
  ['beverages', 'Beverages'],
  ['snacks', 'Snacks'],
  ['dairies', 'Dairy'],
];

/** Map OFF `categories_tags` to a concise human-readable category label. */
export function mapCategory(categoriesTags) {
  if (!Array.isArray(categoriesTags) || categoriesTags.length === 0) return 'Packaged Foods';
  const normalized = new Set();
  for (const tag of categoriesTags) {
    if (typeof tag !== 'string') continue;
    normalized.add(tag.replace(/^[a-z]{2}:/i, '').toLowerCase().trim());
  }
  for (const [slug, label] of CATEGORY_MAP) {
    if (normalized.has(slug)) return label;
  }
  return 'Packaged Foods';
}

const SOLID_ONLY_CATEGORIES = new Set([
  'Chips & Snacks', 'Biscuits & Cookies', 'Chocolate & Candy', 'Sweet Snacks',
  'Bakery & Pastries', 'Bread & Bakery', 'Breakfast Cereals', 'Cheese',
  'Butter & Spreads', 'Instant Noodles & Pasta', 'Spreads & Jams', 'Meat & Deli',
]);

export function isSolidOnlyCategory(category) {
  return SOLID_ONLY_CATEGORIES.has(category);
}

const LIQUID_NAME_RE = /\b(?:cola|coke|pepsi|sprite|fanta|soda|seltzer|energy drink|red bull|monster energy|gatorade|powerade|milkshake|protein shake|iced tea|cold coffee|coconut water|mineral water|sparkling water|tonic water|ginger ale|lemonade|buttermilk|lassi|juice|kefir)\b/i;

const DRY_POWDER_NAME_RE = /\b(?:powder|poudre|(?:drink|beverage|energy|instant|cake|pancake|baking|soup|spice|masala|trail|snack|nut)\s+mix|malt|granules|instant coffee|tea bags?|leaves|cereal|biscuit|cookie|bar|chips|pasta|noodles|cheese|butter|chocolate|ice cream|glucon[\s-]?d|glucose[\s-]?d|enerzal|cedevita|tang|rasna|electrolyte\s+powder|ors\s+powder|creatine)\b/i;

const BEVERAGE_SLUGS = new Set([
  'beverages', 'energy-drinks', 'sodas', 'colas', 'carbonated-drinks', 'soft-drinks',
  'fruit-juices', 'juices-and-nectars', 'waters', 'spring-waters', 'mineral-waters',
  'iced-teas', 'sports-drinks', 'sweetened-beverages', 'unsweetened-beverages',
  'milks', 'plant-based-milk-alternatives', 'beers', 'ciders', 'wines', 'alcoholic-beverages',
  'non-alcoholic-beverages', 'flavored-waters', 'artificially-sweetened-beverages',
]);

export function isBeverageProduct(displayName, category, categoriesTags) {
  if (DRY_POWDER_NAME_RE.test(displayName ?? '')) return false;
  if (isSolidOnlyCategory(category)) return false;
  if (LIQUID_NAME_RE.test(displayName ?? '')) return true;
  if (!Array.isArray(categoriesTags)) return false;
  for (const tag of categoriesTags) {
    if (typeof tag !== 'string') continue;
    const slug = tag.replace(/^[a-z]{2}:/i, '').toLowerCase().trim();
    if (BEVERAGE_SLUGS.has(slug)) return true;
  }
  return false;
}

const ZERO_CAL_ALLOWED_SLUGS = new Set([
  'waters', 'spring-waters', 'mineral-waters', 'sparkling-waters', 'flavored-waters',
  'artificially-sweetened-beverages', 'diet-sodas', 'zero-sugar-sodas', 'unsweetened-beverages',
  'teas', 'herbal-teas', 'green-teas', 'black-teas', 'coffees', 'ground-coffees', 'instant-coffees',
  'salts', 'spices', 'herbs', 'vinegars', 'sweeteners', 'sugar-substitutes', 'chewing-gum',
  'energy-drinks', 'sodas', 'colas', 'soft-drinks', 'beverages',
]);

const ZERO_CAL_NAME_RE = /\b(?:zero|sugar[\s-]?free|no[\s-]?sugar|diet|unsweetened|water|mineral\s+water|sparkling|seltzer|soda\s+water|club\s+soda|black\s+coffee|espresso|green\s+tea|black\s+tea|herbal\s+tea|tea\s+bags?|sea\s+salt|table\s+salt|pink\s+salt|kosher\s+salt|iodized\s+salt|\bsalt\b|\bsel\b|\bsal\b|\bsalz\b|vinegar|stevia|erythritol|monk\s+fruit|sucralose|sweetener)\b/i;

export function allowsZeroCalories(name, categoriesTags) {
  if (ZERO_CAL_NAME_RE.test(name ?? '')) return true;
  if (Array.isArray(categoriesTags)) {
    for (const tag of categoriesTags) {
      if (typeof tag !== 'string') continue;
      const slug = tag.replace(/^[a-z]{2}:/i, '').toLowerCase().trim();
      if (ZERO_CAL_ALLOWED_SLUGS.has(slug)) return true;
    }
  }
  return false;
}

const HIGH_SODIUM_FOOD_RE = /\b(?:salt|sel|salz|\bsal\b|bouillon|stock\s+cube|broth|soy\s+sauce|tamari|fish\s+sauce|miso|marmite|vegemite|seasoning|masala|baking\s+soda|baking\s+powder)\b/i;

export function allowsHighSodium(name, categoriesTags) {
  if (HIGH_SODIUM_FOOD_RE.test(name ?? '')) return true;
  if (Array.isArray(categoriesTags)) {
    for (const tag of categoriesTags) {
      if (typeof tag !== 'string') continue;
      if (/salts|bouillons|soy-sauces|seasonings|condiments|spices/i.test(tag)) return true;
    }
  }
  return false;
}

const POTASSIUM_SALT_RE = /\b(?:lo\s*salt|salt\s*lite|lite\s*salt|potassium\s+salt|low\s+sodium\s+salt|biosal|\bsal\b)\b/i;

export function allowsHighPotassium(name) {
  return POTASSIUM_SALT_RE.test(name ?? '');
}

const IGNORED_COUNTRY_SLUGS = new Set(['world', 'unknown', 'other', 'european-union']);

/** Normalize OFF `countries_tags` to clean lowercase slugs without `en:` prefix. */
export function normalizeCountries(countriesTags) {
  if (!Array.isArray(countriesTags)) return [];
  const out = [];
  const seen = new Set();
  for (const tag of countriesTags) {
    if (typeof tag !== 'string') continue;
    const slug = tag.replace(/^[a-z]{2}:/i, '').toLowerCase().trim();
    if (!slug || IGNORED_COUNTRY_SLUGS.has(slug) || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out;
}
