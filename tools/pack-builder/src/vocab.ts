import type { Food } from './model.ts';

const ASCII_ONLY = /^[\x00-\x7F]*$/;
const ASCII_TOKEN_RE = /[a-z0-9]+/g;
const UNICODE_TOKEN_RE = /[\p{L}\p{M}\p{N}]+/gu;
const LATIN_WORD_RE = /[a-z0-9]+/g;
const PURE_LATIN_RE = /^[a-z]+$/;

/** Precomputed default-serving energy matching app `defaultServingKcal`. */
export function computeServingKcal(food: Pick<Food, 'basis' | 'kcal' | 'serving_g' | 'serving_ml'>): number {
  if (food.basis === 'per_serving') return food.kcal;
  if (food.basis === 'per_100ml') {
    const ml = food.serving_ml !== null && food.serving_ml > 0 ? food.serving_ml : 100;
    return (food.kcal * ml) / 100;
  }
  const g = food.serving_g !== null && food.serving_g > 0 ? food.serving_g : 100;
  return (food.kcal * g) / 100;
}

/** Normalized [0, 1] quality + conciseness score used for popularity-ordered inserts and tie-breaking. */
export function computeSearchPriority(food: Pick<Food, 'name' | 'quality_score'>): number {
  let base = 0.5;
  if (typeof food.quality_score === 'number' && Number.isFinite(food.quality_score)) {
    base = food.quality_score > 1
      ? Math.min(1, food.quality_score / 100)
      : Math.max(0, Math.min(1, food.quality_score));
  }
  const wordCount = food.name.trim().split(/\s+/).filter(Boolean).length;
  const brevity = Math.max(0, 1 - Math.max(0, wordCount - 2) * 0.12);
  return Number((base * 0.7 + brevity * 0.3).toFixed(4));
}

/** Fold Latin diacritics without stripping non-Latin combining marks (e.g. Devanagari matras). */
export function foldLatinDiacritics(value: string): string {
  if (ASCII_ONLY.test(value)) return value.toLowerCase();
  return value.replace(/\p{Script=Latin}\p{M}*/gu, (seg) => seg.normalize('NFD').replace(/\p{M}/gu, '')).toLowerCase();
}

/** Normalized search key matching app `normalizeSearchText` (used for indexed exact lookups). */
export function normalizeExactKey(value: string): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  if (ASCII_ONLY.test(value)) {
    return value.toLowerCase().match(ASCII_TOKEN_RE)?.join(' ') ?? '';
  }
  return foldLatinDiacritics(value).match(UNICODE_TOKEN_RE)?.join(' ') ?? '';
}

export function normalizeBrandNameKey(brand: string | null | undefined, name: string): string {
  const brandNorm = brand ? normalizeExactKey(brand) : '';
  const nameNorm = normalizeExactKey(name);
  return brandNorm ? `${brandNorm} ${nameNorm}`.trim() : nameNorm;
}

/** Extract Latin tokens for `foods_vocab` (matching FTS5 `unicode61 remove_diacritics 2`). */
export function extractLatinVocabTokens(value: string): string[] {
  if (!value) return [];
  const folded = foldLatinDiacritics(value);
  return folded.match(LATIN_WORD_RE)?.filter((t) => t.length >= 2) ?? [];
}

/**
 * Hinglish + English phonetic key for candidate generation.
 */
export function hinglishPhoneticKey(term: string): string {
  const lower = term.toLowerCase();
  if (!PURE_LATIN_RE.test(lower) || lower.length < 2) return lower;
  let s = lower;
  s = s.replace(/chh?/g, '\u0001').replace(/shh?/g, '\u0002');
  s = s
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/([bdgjkmnpqrtvz])h/g, '$1')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/q/g, 'k')
    .replace(/w/g, 'v')
    .replace(/z/g, 's')
    .replace(/x/g, 'ks');
  s = s
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/aa/g, 'a')
    .replace(/ai|ae|ay/g, 'e')
    .replace(/au|ou|ao/g, 'o')
    .replace(/ea/g, 'e')
    .replace(/ie|ei/g, 'i')
    .replace(/y/g, 'i');
  s = s.replace(/(.)\1+/g, '$1');
  s = s.replace(/\u0001/g, 'ch').replace(/\u0002/g, 'sh');
  return s;
}

const SPAM_ALIAS_RE = /\||^how to make\b|\b(?:recipe in \w+|banavani rit|step by step|video recipe)\b/i;

/** Identifies noisy scraped SEO recipe titles that pollute alias matching. */
export function isSpamAlias(alias: string): boolean {
  const trimmed = alias.trim();
  if (!trimmed) return true;
  if (trimmed.length > 72) return true;
  if (trimmed.split(/\s+/).length > 9) return true;
  return SPAM_ALIAS_RE.test(trimmed);
}
