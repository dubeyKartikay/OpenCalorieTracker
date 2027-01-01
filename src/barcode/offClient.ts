import { foodRecordSchema } from '../domain';
import type { FoodBasis, NormalizedBarcode } from '../domain';
import type { OffProduct } from './types';

export type OffLookupErrorKind = 'network' | 'timeout' | 'http' | 'invalid_product';
export class OffLookupError extends Error {
  constructor(readonly kind: OffLookupErrorKind, message: string, readonly status: number | null = null) {
    super(message); this.name = 'OffLookupError';
  }
}
export interface OffLookupOptions { fetchImpl?: typeof fetch; timeoutMs?: number; userAgent?: string; signal?: AbortSignal }
export const OFF_USER_AGENT = 'OpenCalorieTracker/0.1 (https://github.com/dubeyKartikay/OpenCalorieTracker)';
const fields = 'code,product_name,brands,quantity,serving_size,serving_quantity,nutriments,nutrition_data_per';
function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown): string | null { return typeof value === 'string' && value.trim() ? value.trim() : null; }
function number(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const result = Number(value);
  return Number.isFinite(result) && result >= 0 ? result : null;
}

function mapProduct(value: unknown, fallbackCode: string): OffProduct {
  const product = object(value);
  const nutriments = object(product.nutriments);
  const declaration = text(product.nutrition_data_per)?.toLowerCase().replace(/\s/g, '') ?? '';
  // OFF uses the _100g suffix for both mass and volume products. Explicit declarations
  // always take precedence; package volume is only a fallback when nutrition_data_per is absent.
  const explicitMass = /(?:^|[^a-z])100g\b/.test(declaration);
  const explicitVolume = /(?:^|[^a-z])100ml\b/.test(declaration);
  const volume = explicitVolume
    || (!explicitMass && !declaration.includes('serving') && /\b\d+(?:[.,]\d+)?\s*(?:ml|cl|l)\b/i.test(text(product.quantity) ?? ''));
  const hasServing = ['energy-kcal', 'energy-kj', 'energy', 'proteins', 'carbohydrates', 'fat'].some((key) => number(nutriments[`${key}_serving`]) !== null);
  const hasHundred = ['energy-kcal', 'energy-kj', 'energy', 'proteins', 'carbohydrates', 'fat'].some((key) => number(nutriments[`${key}_100g`]) !== null);
  const perServing = (declaration.includes('serving') && hasServing) || (!hasHundred && hasServing);
  const basis: FoodBasis = perServing ? 'per_serving' : volume ? 'per_100ml' : 'per_100g';
  const suffix = perServing ? 'serving' : '100g';
  const nutrient = (name: string) => number(nutriments[`${name}_${suffix}`]);
  const kcal = nutrient('energy-kcal');
  const kj = nutrient('energy-kj') ?? nutrient('energy'); // OFF's unqualified energy is kJ.
  const sodium = nutrient('sodium');
  const salt = nutrient('salt');
  const servingLabel = text(product.serving_size);
  const measure = /(?:^|[^\d.])(\d+(?:[.,]\d+)?)\s*(kg|g|ml|cl|l)\b/i.exec(servingLabel ?? '');
  const servingQuantity = number(product.serving_quantity);
  const amount = measure ? Number(measure[1]!.replace(',', '.')) : servingQuantity;
  const unit = measure?.[2]?.toLowerCase();
  const positive = amount !== null && amount > 0 ? amount : null;
  const serving_g = positive !== null && (unit === 'g' || unit === 'kg') ? positive * (unit === 'kg' ? 1000 : 1) : null;
  const serving_ml = positive !== null && (unit === 'ml' || unit === 'cl' || unit === 'l') ? positive * (unit === 'l' ? 1000 : unit === 'cl' ? 10 : 1) : null;
  const code = text(product.code) ?? fallbackCode;
  const food = foodRecordSchema.safeParse({
    id: `off:${code}`, name: text(product.product_name) ?? `Open Food Facts ${code}`, brand: text(product.brands),
    prep_state: 'unknown', basis, serving_g, serving_ml,
    units: serving_g !== null || serving_ml !== null ? [{ label: servingLabel ?? 'serving', grams: serving_g, ml: serving_ml }] : [],
    nutrients: {
      kcal: kcal ?? (kj === null ? null : kj / 4.184), protein_g: nutrient('proteins'), carbs_g: nutrient('carbohydrates'), fat_g: nutrient('fat'),
      fiber_g: nutrient('fiber'), sugar_g: nutrient('sugars'), sat_fat_g: nutrient('saturated-fat'),
      sodium_mg: sodium !== null ? sodium * 1000 : salt !== null ? salt * 393.4 : null,
      calcium_mg: nutrient('calcium') === null ? null : nutrient('calcium')! * 1000,
      iron_mg: nutrient('iron') === null ? null : nutrient('iron')! * 1000,
      potassium_mg: nutrient('potassium') === null ? null : nutrient('potassium')! * 1000,
    },
    provenance_kind: 'database', source_pack_id: 'open-food-facts-live', source_id: code, source_version: new Date().toISOString().slice(0, 10),
  });
  if (!food.success) throw new OffLookupError('invalid_product', 'Open Food Facts product has incomplete or invalid core nutrition');
  return { food: food.data, attribution: { name: 'Open Food Facts', license: 'ODbL-1.0', url: `https://world.openfoodfacts.org/product/${encodeURIComponent(code)}` } };
}

/** UPC-E must be expanded; GS1 element strings must never enter the product URL. */
function lookupCode(normalized: NormalizedBarcode): string {
  if (normalized.symbology === 'upc_e') return normalized.gtin14.slice(2);
  if (normalized.symbology === 'gs1') return normalized.gtin14;
  return normalized.rawCode.trim();
}

async function requestOff(url: string, options: OffLookupOptions): Promise<Record<string, unknown> | null> {
  if (options.signal?.aborted) throw new OffLookupError('timeout', 'Open Food Facts lookup cancelled');
  const timeoutMs = options.timeoutMs ?? 8000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new OffLookupError('timeout', 'OFF timeout must be a positive finite duration');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  const timeout = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new OffLookupError('timeout', 'Open Food Facts lookup cancelled')), { once: true });
    timer = setTimeout(() => { reject(new OffLookupError('timeout', 'Open Food Facts lookup timed out')); controller.abort(); }, timeoutMs);
  });
  try {
    return await Promise.race([timeout, (async () => {
      const response = await (options.fetchImpl ?? fetch)(url, {
        headers: { 'User-Agent': options.userAgent ?? OFF_USER_AGENT }, signal: controller.signal,
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new OffLookupError('http', `Open Food Facts HTTP ${response.status}`, response.status);
      return object(await response.json());
    })()]);
  } catch (error) {
    if (error instanceof OffLookupError) throw error;
    if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw new OffLookupError('timeout', 'Open Food Facts lookup timed out');
    throw new OffLookupError('network', error instanceof Error ? error.message : 'Open Food Facts network lookup failed');
  } finally {
    options.signal?.removeEventListener('abort', abort);
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function fetchOpenFoodFactsProduct(normalized: NormalizedBarcode, options: OffLookupOptions = {}): Promise<OffProduct | null> {
  const code = lookupCode(normalized);
  const body = await requestOff(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json?fields=${fields}`, options);
  return !body || body.status === 0 ? null : mapProduct(body.product, code);
}

// Share a rolling budget across drafts in this app, without retaining product names.
export function createOpenFoodFactsSearch(now = () => performance.now()) {
  const searchTimes: number[] = [];
  return async (query: string, options: OffLookupOptions = {}): Promise<OffProduct[]> => {
    if (options.signal?.aborted) throw new OffLookupError('timeout', 'Open Food Facts lookup cancelled');
    const terms = query.trim().replace(/\s+/g, ' ');
    if (!terms || terms.length > 160) return [];
    const time = now();
    while (searchTimes.length && searchTimes[0]! <= time - 60_000) searchTimes.shift();
    if (searchTimes.length >= 10) throw new OffLookupError('http', 'Open Food Facts search limit reached', 429);
    searchTimes.push(time);
    return searchProducts(terms, options);
  };
}

function productLabel(value: unknown): string | null {
  return text(value)?.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 160) || null;
}

// Full-text searches use the CGI endpoint. The v2 search endpoint only supports structured filters.
async function searchProducts(terms: string, options: OffLookupOptions): Promise<OffProduct[]> {
  const url = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(terms)}&search_simple=1&action=process&json=1&page_size=20&fields=${fields}`;
  const body = await requestOff(url, { timeoutMs: 5000, ...options });
  if (!Array.isArray(body?.products)) throw new OffLookupError('invalid_product', 'Invalid Open Food Facts search response');
  const results = new Map<string, OffProduct>();
  for (const row of body.products) {
    const product = object(row);
    const code = text(product.code);
    const name = productLabel(product.product_name);
    if (!code || !/^\d{4,14}$/.test(code) || !name || results.has(code)) continue;
    try {
      results.set(code, mapProduct({
        ...product, product_name: name, brands: productLabel(product.brands), serving_size: productLabel(product.serving_size),
      }, code));
      if (results.size === 6) break;
    } catch (error) {
      // A listing without complete macros shouldn't hide other usable matches.
      if (!(error instanceof OffLookupError && error.kind === 'invalid_product')) throw error;
    }
  }
  return [...results.values()];
}
