const ASCII_ONLY = /^[\x00-\x7F]*$/;
const ASCII_TOKEN_RE = /[a-z0-9]+/g;
const UNICODE_TOKEN_RE = /[\p{L}\p{M}\p{N}]+/gu;
const PURE_LATIN_RE = /^[a-z]+$/;
const PURE_DIGITS_RE = /^\d+$/;
const NUMERIC_TOKEN_RE = /^\d+(?:\.\d+)?$/;
const STANDALONE_MEASUREMENT_UNIT_RE = /^(?:g|gm|gms|gram|grams|kg|kilogram|kilograms|ml|milliliter|milliliters|millilitre|millilitres|l|liter|liters|litre|litres|oz|ounce|ounces|lb|lbs|pound|pounds)$/i;
const QTY_UNIT_TOKEN_RE = /^(?:\d+(?:\.\d+)?(?:g|gm|gms|gram|grams|kg|ml|l|oz|lb|lbs|kcal|cal)?|cup|cups|bowl|bowls|tbsp|tsp|slice|slices|piece|pieces|pcs|serving|servings|plate|plates|glass|glasses|katori|katoris|scoop|scoops|pack|packet|medium|small|large)$/i;

/**
 * Fold Latin diacritics without stripping non-Latin combining marks
 * (e.g. preserves Devanagari vowel signs in "दाल" while folding "Café" -> "cafe").
 */
export function foldLatinDiacritics(value: string): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  if (ASCII_ONLY.test(value)) return value.toLowerCase();
  return value
    .replace(/\p{Script=Latin}\p{M}*/gu, (seg) => seg.normalize('NFD').replace(/\p{M}/gu, ''))
    .toLowerCase();
}

export function normalizeSearchText(value: string): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  if (ASCII_ONLY.test(value)) {
    return value.toLowerCase().match(ASCII_TOKEN_RE)?.join(' ') ?? '';
  }
  const folded = foldLatinDiacritics(value);
  return folded.match(UNICODE_TOKEN_RE)?.join(' ') ?? '';
}

export function queryTokens(query: string): string[] {
  return normalizeSearchText(query).split(' ').filter(Boolean);
}

/**
 * Hinglish + English phonetic key matching pack-builder `foods_vocab.phonetic`.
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

/** Light English plural/possessive stemmer; caller should verify candidate exists in vocab. */
export function lightStem(token: string): string {
  if (!PURE_LATIN_RE.test(token) || token.length <= 3) return token;
  if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('oes') && token.length > 4) return token.slice(0, -2);
  if (/(?:ch|sh|x|z)es$/.test(token) && token.length > 4) return token.slice(0, -2);
  if (
    token.endsWith('s') &&
    !token.endsWith('ss') &&
    !token.endsWith('us') &&
    !token.endsWith('as') &&
    token.length >= 4
  ) {
    return token.slice(0, -1);
  }
  return token;
}

/** Optimal String Alignment (restricted Damerau-Levenshtein) distance with early exit. */
export function osaDistance(a: string, b: string, maxDist: number): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (la === 0) return lb <= maxDist ? lb : maxDist + 1;
  if (lb === 0) return la <= maxDist ? la : maxDist + 1;

  let prev2 = new Int16Array(lb + 1);
  let prev1 = new Int16Array(lb + 1);
  let curr = new Int16Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev1[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = i;
    const ai = a.charCodeAt(i - 1);
    const aiPrev = i > 1 ? a.charCodeAt(i - 2) : -1;
    for (let j = 1; j <= lb; j++) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      let v = Math.min(prev1[j]! + 1, curr[j - 1]! + 1, prev1[j - 1]! + cost);
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && aiPrev === bj) {
        const trans = prev2[j - 2]! + 1;
        if (trans < v) v = trans;
      }
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev2;
    prev2 = prev1;
    prev1 = curr;
    curr = tmp;
  }
  return prev1[lb]!;
}

const SOFT_FILLER_WORDS = new Set([
  'a', 'an', 'the', 'of', 'with', 'and', 'in', 'on', 'for', 'to', 'from', 'by', 'at', 'or', 'style',
  'homemade', 'recipe', 'easy', 'quick', 'simple', 'fresh', 'classic', 'traditional', 'authentic',
  // Hinglish fillers
  'ka', 'ki', 'ke', 'aur', 'wala', 'wali', 'wale', 'se', 'mein', 'me',
]);

const PREP_SOFT_WORDS = new Set(['raw', 'cooked', 'prepared']);

export interface ClassifiedQueryTokens {
  all: string[];
  required: string[];
  soft: string[];
}

/**
 * Splits query tokens into required content words vs. soft boosters
 * (English/Hinglish fillers, prep words, quantities/units).
 * If every token is soft, promotes all tokens to required so the query stays meaningful.
 */
export function classifyQueryTokens(query: string): ClassifiedQueryTokens {
  const all = queryTokens(query);
  if (all.length <= 1) return { all, required: all, soft: [] };

  const required: string[] = [];
  const soft: string[] = [];
  for (let i = 0; i < all.length; i++) {
    const token = all[i]!;
    const afterNumberUnit = i > 0 && NUMERIC_TOKEN_RE.test(all[i - 1]!) && STANDALONE_MEASUREMENT_UNIT_RE.test(token);
    if (afterNumberUnit || SOFT_FILLER_WORDS.has(token) || PREP_SOFT_WORDS.has(token) || QTY_UNIT_TOKEN_RE.test(token)) {
      soft.push(token);
    } else {
      required.push(token);
    }
  }
  if (required.length === 0) return { all, required: all, soft: [] };
  return { all, required, soft };
}

/**
 * Curated culinary synonym, regional transliteration, and brand-nickname groups.
 * Checked against the merged pack vocabulary at query time so only terms that exist
 * in mounted packs are expanded.
 */
const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['dahi', 'curd', 'yogurt', 'yoghurt'],
  ['baingan', 'brinjal', 'eggplant', 'aubergine'],
  ['dhania', 'coriander', 'cilantro'],
  ['chana', 'channa', 'chole', 'chhole', 'chickpea', 'chickpeas', 'garbanzo'],
  ['bhindi', 'okra', 'ladyfinger'],
  ['palak', 'spinach'],
  ['aloo', 'alu', 'potato', 'potatoes'],
  ['gobi', 'gobhi', 'cauliflower'],
  ['matar', 'mutter', 'peas'],
  ['roti', 'chapati', 'chapathi', 'phulka'],
  ['dal', 'daal', 'dhal', 'lentil', 'lentils'],
  ['rajma', 'kidney'],
  ['capsicum', 'bellpepper'],
  ['zucchini', 'courgette'],
  ['shrimp', 'prawn', 'prawns'],
  ['oats', 'oatmeal', 'porridge'],
  ['donut', 'doughnut'],
  ['omelet', 'omelette'],
  ['kebab', 'kabab'],
  ['biryani', 'biriyani'],
  ['pulao', 'pulav', 'pilaf'],
  ['khichdi', 'khichri'],
  ['sabzi', 'sabji'],
  ['paratha', 'parantha', 'parotta'],
  ['raita', 'rayta'],
  ['halwa', 'halva'],
  ['poori', 'puri'],
  ['idli', 'idly'],
  ['vada', 'wada'],
  ['sambar', 'sambhar'],
  ['pakora', 'pakoda'],
  ['barfi', 'burfi'],
  ['ladoo', 'laddu'],
  ['makhani', 'makhni'],
  ['kadai', 'kadhai', 'karahi'],
  ['keema', 'kheema'],
  ['chilla', 'cheela'],
  ['suji', 'sooji', 'rava', 'semolina'],
  ['chaas', 'buttermilk'],
  ['lauki', 'ghiya'],
  ['methi', 'fenugreek'],
  ['jeera', 'cumin'],
  ['haldi', 'turmeric'],
  ['moong', 'mung'],
  ['toor', 'tur', 'arhar'],
  ['besan', 'chickpea'],
  ['pyaz', 'onion'],
  ['tamatar', 'tomato'],
  ['adrak', 'ginger'],
  ['lehsun', 'garlic'],
  ['mirch', 'chili', 'chilli'],
  ['makhan', 'butter'],
  ['doodh', 'milk'],
  ['anda', 'egg', 'eggs'],
  ['murgh', 'chicken'],
  ['gosht', 'mutton', 'lamb'],
  ['machli', 'fish'],
  ['chawal', 'rice'],
  ['kaju', 'cashew'],
  ['badam', 'almond'],
  ['pista', 'pistachio'],
  ['kishmish', 'raisin'],
  ['akhrot', 'walnut'],
  ['moongfali', 'peanut', 'groundnut'],
  ['nariyal', 'coconut'],
  ['kesar', 'saffron'],
  ['elaichi', 'cardamom'],
  ['anar', 'pomegranate'],
  ['amrood', 'guava'],
  ['amla', 'gooseberry'],
  ['anjeer', 'fig'],
  ['khajoor', 'date', 'dates'],
  ['golgappa', 'panipuri', 'puchka'],
  ['lasagna', 'lasagne'],
  ['momos', 'dumpling', 'dumplings'],
  ['bbq', 'barbeque', 'barbecue'],
  ['mcd', 'mcdonald', 'mcdonalds'],
  ['bk', 'burger'],
  ['ccd', 'coffee'],
];

const SYNONYMS_BY_TERM = new Map<string, readonly string[]>();
for (const group of SYNONYM_GROUPS) {
  for (const term of group) {
    const existing = SYNONYMS_BY_TERM.get(term);
    if (existing) {
      SYNONYMS_BY_TERM.set(term, [...new Set([...existing, ...group])]);
    } else {
      SYNONYMS_BY_TERM.set(term, group);
    }
  }
}

export interface VocabEntry {
  term: string;
  docCount: number;
  phonetic: string;
}

export interface TokenVariant {
  term: string;
  editDistance: number;
  via: 'exact' | 'stem' | 'synonym' | 'phonetic' | 'fuzzy';
  prefix: boolean;
}

export interface ExpandedToken {
  original: string;
  variants: TokenVariant[];
  /** Best non-exact correction if a typo/phonetic correction was used. */
  correction: string | null;
  /** Corpus-wide distinctiveness weight (smooth IDF from merged pack vocab; defaults to 1). */
  weight?: number | undefined;
}

/**
 * Lightweight, low-memory (~2-3 MB) vocabulary index merged across enabled packs.
 * Uses grouped flat arrays (firstChar + length) and phonetic buckets instead of
 * memory-heavy SymSpell 2-delete maps, staying fast and lean on Hermes & Web WASM.
 */
export class MergedVocabIndex {
  readonly version: number;
  readonly corpusDocCount: number;
  readonly maxDocCount: number;
  private readonly docCountByTerm = new Map<string, number>();
  private readonly byPhonetic = new Map<string, string[]>();
  private readonly byInitialAndLen = new Map<string, string[]>();
  private readonly byPrefix2 = new Map<string, string[]>();

  constructor(entries: Iterable<VocabEntry>, version = 1, corpusDocCount?: number) {
    this.version = version;
    const mergedCounts = new Map<string, { count: number; phonetic: string }>();
    for (const entry of entries) {
      if (!entry.term || entry.docCount <= 0) continue;
      const existing = mergedCounts.get(entry.term);
      if (existing) {
        existing.count += entry.docCount;
      } else {
        mergedCounts.set(entry.term, { count: entry.docCount, phonetic: entry.phonetic || hinglishPhoneticKey(entry.term) });
      }
    }

    let maxCount = 0;
    for (const [term, { count, phonetic }] of mergedCounts) {
      this.docCountByTerm.set(term, count);
      if (count > maxCount) maxCount = count;
      if (count < 2 || !PURE_LATIN_RE.test(term)) continue;

      if (term.length >= 3 && phonetic.length >= 2) {
        const list = this.byPhonetic.get(phonetic);
        if (list) list.push(term);
        else this.byPhonetic.set(phonetic, [term]);
      }

      if (term.length >= 4) {
        const key = `${term[0]}:${term.length}`;
        const bucket = this.byInitialAndLen.get(key);
        if (bucket) bucket.push(term);
        else this.byInitialAndLen.set(key, [term]);

        const p2 = term.slice(0, 2);
        const p2List = this.byPrefix2.get(p2);
        if (p2List) p2List.push(term);
        else this.byPrefix2.set(p2, [term]);
      }
    }

    this.maxDocCount = maxCount;
    this.corpusDocCount = Math.max(corpusDocCount ?? 0, maxCount, 1);

    // Sort buckets by descending docCount so frequent words come first.
    const byFreqDesc = (a: string, b: string) => (this.docCountByTerm.get(b) ?? 0) - (this.docCountByTerm.get(a) ?? 0);
    for (const list of this.byPhonetic.values()) list.sort(byFreqDesc);
    for (const list of this.byInitialAndLen.values()) list.sort(byFreqDesc);
    for (const list of this.byPrefix2.values()) list.sort(byFreqDesc);
  }

  get size(): number {
    return this.docCountByTerm.size;
  }

  freq(term: string): number {
    return this.docCountByTerm.get(term) ?? 0;
  }

  /**
   * Smooth inverse-document-frequency weight across all enabled packs so distinctive
   * query words count more than common category/dish words (e.g. "california" > "burrito").
   */
  tokenWeight(token: Pick<ExpandedToken, 'original' | 'correction'>): number {
    if (this.size === 0) return 1;
    let df = this.freq(token.original);
    if (df === 0) {
      const stem = lightStem(token.original);
      if (stem !== token.original) df = this.freq(stem);
    }
    if (df === 0 && token.correction) {
      df = this.freq(token.correction);
    }
    const n = Math.max(this.corpusDocCount, this.maxDocCount, 5);
    return Math.log((n + 1) / (df + 1)) + 1;
  }

  hasPrefixMatch(prefix: string): boolean {
    if (prefix.length < 2) return true;
    const list = this.byPrefix2.get(prefix.slice(0, 2));
    if (!list) return false;
    return list.some((word) => word.startsWith(prefix));
  }

  /** Total document frequency of vocabulary words starting with `prefix` (suppresses fuzzy on valid prefixes like "pizz"). */
  prefixMatchDocCount(prefix: string): number {
    if (prefix.length < 2) return 0;
    const list = this.byPrefix2.get(prefix.slice(0, 2));
    if (!list) return 0;
    let total = 0;
    for (const word of list) {
      if (word.startsWith(prefix)) {
        total += this.freq(word);
        if (total >= 20) return total;
      }
    }
    return total;
  }

  /** Try splitting a compound word ("pavbhaji" -> ["pav", "bhaji"]) if both halves are common. */
  splitCompound(token: string): [string, string] | null {
    if (!PURE_LATIN_RE.test(token) || token.length < 6 || this.freq(token) >= 5) return null;
    let best: { left: string; right: string; score: number } | null = null;
    for (let i = 3; i <= token.length - 3; i++) {
      const left = token.slice(0, i);
      const right = token.slice(i);
      const fl = this.freq(left);
      const fr = this.freq(right);
      if (fl >= 5 && fr >= 5) {
        const score = Math.min(fl, fr);
        if (!best || score > best.score) best = { left, right, score };
      }
    }
    return best ? [best.left, best.right] : null;
  }

  /** Try joining adjacent tokens ("mc", "donalds" -> "mcdonald") if joined form exists in vocab. */
  joinPair(left: string, right: string): string | null {
    if (!PURE_LATIN_RE.test(left) || !PURE_LATIN_RE.test(right)) return null;
    const joined = left + right;
    if (this.freq(joined) >= 2) return joined;
    const stemmed = lightStem(joined);
    if (stemmed !== joined && this.freq(stemmed) >= 2) return stemmed;
    return null;
  }

  expandToken(token: string, options: { isLast: boolean; allowFuzzy: boolean; includeSynonyms?: boolean }): ExpandedToken {
    const exactFreq = this.freq(token);
    const stem = lightStem(token);
    const stemFreq = stem !== token ? this.freq(stem) : 0;

    const variants: TokenVariant[] = [
      { term: token, editDistance: 0, via: 'exact', prefix: options.isLast && token.length >= 2 },
    ];
    const seen = new Set<string>([token]);

    if (stem !== token && stemFreq >= 2) {
      variants.push({ term: stem, editDistance: 0, via: 'stem', prefix: false });
      seen.add(stem);
    }

    // Curated synonyms (only terms present in mounted pack vocab).
    if (options.includeSynonyms !== false) {
      const synGroup = SYNONYMS_BY_TERM.get(token) ?? (stem !== token ? SYNONYMS_BY_TERM.get(stem) : undefined);
      if (synGroup) {
        const validSyns = synGroup
          .filter((syn) => !seen.has(syn) && this.freq(syn) >= 2)
          .sort((a, b) => this.freq(b) - this.freq(a))
          .slice(0, 3);
        for (const syn of validSyns) {
          variants.push({ term: syn, editDistance: 0, via: 'synonym', prefix: false });
          seen.add(syn);
        }
      }
    }

    let correction: string | null = null;
    const dominantExactFreq = Math.max(exactFreq, stemFreq);
    // Suppress fuzzy expansion on an actively typed final word when it already has strong literal prefix matches (e.g. "pizz" -> "pizza").
    const strongLiteralPrefix = options.isLast && token.length >= 3 && this.prefixMatchDocCount(token) >= 20;

    // Strict anti-bogus guardrails for fuzzy & phonetic expansion:
    // - Latin-only, length >= 4, never digits
    // - Trigger only if exact/stem is absent or rare (< 20 docs) and not an active strong prefix
    if (
      options.allowFuzzy &&
      !strongLiteralPrefix &&
      this.size > 0 &&
      PURE_LATIN_RE.test(token) &&
      !PURE_DIGITS_RE.test(token) &&
      token.length >= 4 &&
      dominantExactFreq < 20
    ) {
      const len = token.length;
      const maxD = len >= 7 ? 2 : 1;
      const hits: { term: string; dist: number; effectiveDist: number; via: 'phonetic' | 'fuzzy'; freq: number }[] = [];
      const evaluated = new Set<string>(seen);

      // 1. Exact Hinglish/English phonetic bucket (treated as half-edit when OSA <= 2).
      const phonetic = hinglishPhoneticKey(token);
      const phoneticBucket = this.byPhonetic.get(phonetic);
      if (phoneticBucket) {
        for (const cand of phoneticBucket) {
          if (evaluated.has(cand)) continue;
          const f = this.freq(cand);
          if (f < 2) continue;
          if (dominantExactFreq > 0 && f < Math.max(20, dominantExactFreq * 4)) continue;
          const d = osaDistance(token, cand, 3);
          if (d <= 3) {
            evaluated.add(cand);
            hits.push({
              term: cand,
              dist: Math.min(d, 1),
              effectiveDist: d <= 2 ? 0.5 : 1,
              via: 'phonetic',
              freq: f,
            });
          }
        }
      }

      // 2. Grouped first-letter (+ first-two-letter swap) & length scan.
      const initials = [token[0]!];
      if (token.length >= 2 && token[1] !== token[0]) initials.push(token[1]!);

      for (const init of initials) {
        const isSwapInitial = init !== token[0];
        for (let candLen = Math.max(4, len - maxD); candLen <= len + maxD; candLen++) {
          const bucket = this.byInitialAndLen.get(`${init}:${candLen}`);
          if (!bucket) continue;
          for (const cand of bucket) {
            if (evaluated.has(cand)) continue;
            const f = this.freq(cand);
            if (f < 2) continue;
            if (dominantExactFreq > 0 && f < Math.max(20, dominantExactFreq * 4)) continue;
            if (isSwapInitial && !(cand[0] === token[1] && cand[1] === token[0])) continue;
            const d = osaDistance(token, cand, maxD);
            if (d > maxD) continue;
            // First-char lock for short words (<= 5) and all 2-edit candidates.
            const sameStart = token[0] === cand[0] || (token[0] === cand[1] && token[1] === cand[0]);
            if ((len <= 5 || d === 2) && !sameStart) continue;
            evaluated.add(cand);
            hits.push({ term: cand, dist: d, effectiveDist: d, via: 'fuzzy', freq: f });
          }
        }
      }

      // 3. Prefix-aware correction for the actively typed final word ("brocol" -> "broccoli")
      // when neither exact prefix nor whole-word match found anything.
      if (options.isLast && hits.length === 0 && dominantExactFreq === 0 && !this.hasPrefixMatch(token)) {
        const p2Candidates = this.byPrefix2.get(token.slice(0, 2)) ?? [];
        for (const cand of p2Candidates) {
          if (evaluated.has(cand) || cand.length <= len) continue;
          const f = this.freq(cand);
          if (f < 5) continue;
          const sliceSame = cand.slice(0, len);
          const sliceLong = cand.slice(0, Math.min(cand.length, len + 1));
          const d = Math.min(osaDistance(token, sliceSame, 1), osaDistance(token, sliceLong, 1));
          if (d <= 1) {
            evaluated.add(cand);
            hits.push({ term: cand, dist: 1, effectiveDist: 1, via: 'fuzzy', freq: f });
            if (hits.length >= 6) break;
          }
        }
      }

      hits.sort((a, b) => a.effectiveDist - b.effectiveDist || b.freq - a.freq);
      if (hits.length > 0) {
        const bestEff = hits[0]!.effectiveDist;
        const bestFreq = hits[0]!.freq;
        let added = 0;
        for (const hit of hits) {
          if (hit.effectiveDist > Math.ceil(bestEff)) break;
          if (hit.freq < bestFreq * 0.05) continue;
          variants.push({
            term: hit.term,
            editDistance: hit.dist,
            via: hit.via,
            prefix: false,
          });
          seen.add(hit.term);
          if (correction === null) correction = hit.term;
          if (++added >= 3) break;
        }
      }
    }

    return { original: token, variants, correction };
  }
}

/** Helper to check if a single user-library word fuzzy-matches a query token under the same guardrails. */
export function matchWordWithTypoGuardrails(
  queryToken: string,
  word: string,
  options: { allowPrefix: boolean; allowFuzzy: boolean },
): { matched: boolean; editDistance: number; via: 'exact' | 'stem' | 'synonym' | 'phonetic' | 'fuzzy' } {
  if (word === queryToken) return { matched: true, editDistance: 0, via: 'exact' };
  const qStem = lightStem(queryToken);
  const wStem = lightStem(word);
  if (qStem === word || qStem === wStem) return { matched: true, editDistance: 0, via: 'stem' };
  if (options.allowPrefix && queryToken.length >= 1 && word.startsWith(queryToken)) {
    return { matched: true, editDistance: 0, via: 'exact' };
  }
  const syns = SYNONYMS_BY_TERM.get(queryToken) ?? SYNONYMS_BY_TERM.get(qStem);
  if (syns && (syns.includes(word) || syns.includes(wStem))) {
    return { matched: true, editDistance: 0, via: 'synonym' };
  }
  if (!options.allowFuzzy || !PURE_LATIN_RE.test(queryToken) || !PURE_LATIN_RE.test(word)) {
    return { matched: false, editDistance: 99, via: 'fuzzy' };
  }
  if (queryToken.length < 4 || word.length < 4) {
    return { matched: false, editDistance: 99, via: 'fuzzy' };
  }
  const maxD = queryToken.length >= 7 ? 2 : 1;
  const d = osaDistance(queryToken, word, maxD);
  if (d <= maxD) {
    const sameStart = queryToken[0] === word[0] || (queryToken[0] === word[1] && queryToken[1] === word[0]);
    if ((queryToken.length <= 5 || d === 2) && !sameStart) {
      return { matched: false, editDistance: 99, via: 'fuzzy' };
    }
    return { matched: true, editDistance: d, via: 'fuzzy' };
  }
  if (hinglishPhoneticKey(queryToken) === hinglishPhoneticKey(word) && osaDistance(queryToken, word, 3) <= 3) {
    return { matched: true, editDistance: 1, via: 'phonetic' };
  }
  return { matched: false, editDistance: 99, via: 'fuzzy' };
}
