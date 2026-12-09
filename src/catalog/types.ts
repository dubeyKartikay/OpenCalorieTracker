import type { FoodRecord, NormalizedBarcode, PackMeta, PrepState } from '../domain';

export type SearchKind = 'all' | 'food' | 'meal';
export interface SearchOptions {
  limit?: number;
  preferredPrepState?: PrepState;
  exactMeals?: boolean;
  energyUnit?: 'kcal' | 'kJ';
  kind?: SearchKind;
}
export interface SearchCandidate {
  food: FoodRecord;
  bucket: 'yours' | 'database';
  sourceLabel: string;
  packPriority: number;
  matchTier: 0 | 1 | 2 | 3;
  prepStateMatch: boolean;
  withinPackRank: number;
  matchedAlias: string | null;
}
export interface CatalogSearchResult {
  yours: SearchCandidate[];
  database: SearchCandidate[];
  hasMoreYours: boolean;
  hasMoreDatabase: boolean;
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
