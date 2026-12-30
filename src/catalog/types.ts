import type { FoodRecord, NormalizedBarcode, PackMeta, PrepState, Quantity } from '../domain';

export type SearchKind = 'all' | 'food' | 'meal';

export type SearchMatchClass =
  | 0 // Exact normalized name or exact brand+name
  | 1 // Exact stemmed name or exact alias
  | 2 // Word-boundary phrase prefix of name or brand+name
  | 3 // All required query words matched as whole words in name/brand
  | 4 // All required query words matched as word prefixes in name/brand
  | 5 // Matched via alias, category, or synonym
  | 6 // Fuzzy/phonetic match (edit distance <= 1)
  | 7 // Fuzzy match (edit distance 2)
  | 8; // Partial / relaxed subset fallback match

export type SearchMatchedVia =
  | 'name'
  | 'brand'
  | 'alias'
  | 'category'
  | 'synonym'
  | 'fuzzy'
  | 'calorie'
  | 'intent';

export interface SearchOptions {
  limit?: number;
  preferredPrepState?: PrepState;
  exactMeals?: boolean;
  energyUnit?: 'kcal' | 'kJ';
  kind?: SearchKind;
  /** Disable typo/phonetic expansion (e.g. "Search instead for ..." escape hatch). */
  disableTypoCorrection?: boolean;
  /** Cooperative cancellation for superseded rapid-typing searches. */
  signal?: AbortSignal;
}

export interface SearchCandidate {
  food: FoodRecord;
  bucket: 'yours' | 'database';
  sourceLabel: string;
  packPriority: number;
  matchTier: 0 | 1 | 2 | 3;
  matchClass?: SearchMatchClass | undefined;
  editDistance?: number | undefined;
  matchedVia?: SearchMatchedVia | undefined;
  /** Pack-independent relevance score (distinctive term coverage, phrase match, conciseness) comparable across packs. */
  relevanceScore?: number | undefined;
  /** Pack-local tie-break score (higher is better; only compared within the same pack). */
  withinPackScore?: number | undefined;
  /** True when an earlier candidate already occupies the same (normalizedName, normalizedBrand). */
  isDuplicateName?: boolean | undefined;
  /** True when another zero-edit candidate shares the same (normalizedName, normalizedBrand) and matchClass. */
  hasSameNamePeer?: boolean | undefined;
  prepStateMatch: boolean;
  withinPackRank: number;
  matchedAlias: string | null;
}

export interface CatalogSearchResult {
  yours: SearchCandidate[];
  database: SearchCandidate[];
  hasMoreYours: boolean;
  hasMoreDatabase: boolean;
  /** Populated when typo/phonetic correction expanded the user's query. */
  correctedQuery?: string | null;
  /** Populated when the search query requested a specific serving (e.g. "30 g Cadbury Dairy Milk"). */
  requestedQuantity?: Quantity | null;
  failedPackIds?: string[];
}

export interface FoodSourceAdapter {
  readonly sourceId: string;
  readonly bucket: 'yours' | 'database';
  getMeta(): Promise<PackMeta>;
  search(query: string, options?: SearchOptions): Promise<SearchCandidate[]>;
  getById(foodId: string): Promise<FoodRecord | null>;
  lookupBarcode(normalized: NormalizedBarcode): Promise<FoodRecord | null>;
}
