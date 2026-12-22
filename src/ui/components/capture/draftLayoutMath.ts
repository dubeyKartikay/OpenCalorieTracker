import type { DraftActivity } from '../../../ai';
import { number } from '../../format';
import type { SearchCandidate } from '../../../catalog';

export const COMPACT_PROMPT_HEIGHT = 44;
export const EXPANDED_PROMPT_MIN_HEIGHT = 76;
export const EXPANDED_PROMPT_MAX_HEIGHT = 160;
const WRAP_HEIGHT_THRESHOLD = 52;

// The draft suggestion affects the action only. Give the editor more space only
// when its contents occupy another line, and shrink again after a deletion.
export function shouldExpandPromptField(text: string, contentHeight: number): boolean {
  return text.includes('\n') || (text.trim().length > 0 && Number.isFinite(contentHeight) && contentHeight >= WRAP_HEIGHT_THRESHOLD);
}

/** Target height for the in-place growing top field, bounded so results stay visible underneath. */
export function computePromptFieldHeight(expanded: boolean, contentHeight: number): number {
  const measured = Number.isFinite(contentHeight) && contentHeight > 0 ? Math.ceil(contentHeight) : COMPACT_PROMPT_HEIGHT;
  if (!expanded) return COMPACT_PROMPT_HEIGHT;
  return Math.max(EXPANDED_PROMPT_MIN_HEIGHT, Math.min(EXPANDED_PROMPT_MAX_HEIGHT, measured + 6));
}

export function suggestDraft(text: string, results: readonly Pick<SearchCandidate, 'matchTier' | 'matchClass' | 'matchedVia'>[], unsettled: boolean): boolean {
  if (unsettled || results.some(row => row.matchTier === 0 || row.matchedVia === 'intent' || row.matchedVia === 'calorie')) return false;
  return text.length >= 38 || text.includes('\n') || (text.length >= 5 && results.every(row => row.matchClass === 8));
}

export type DraftPortionCertainty = 'stated' | 'estimated';

/** Build up to 3 clean rounded gram presets (low / mid / high) from an estimate range. */
export function buildRangePresets(range: { min_g: number; max_g: number }): number[] {
  const min = Math.round(range.min_g);
  const max = Math.round(range.max_g);
  if (max <= min) return max > 0 ? [max] : [];
  const mid = Math.round((min + max) / 2);
  return [...new Set([min, mid, max])].filter(value => value > 0);
}

/** Provenance and the estimate range for the expanded ingredient row. */
export function formatExpandedCertaintyLine(options: {
  sourceLabel: string;
  isEstimatedSource?: boolean | undefined;
  portionCertainty: DraftPortionCertainty;
  estimateRangeGrams?: { min_g: number; max_g: number } | null | undefined;
}): string {
  const source = options.isEstimatedSource ? 'AI estimate' : options.sourceLabel;
  if (options.portionCertainty === 'stated') return source;
  const range = options.estimateRangeGrams;
  return range
    ? `${source} · ${number(range.min_g, 1)}–${number(range.max_g, 1)} g`
    : `${source} · Estimated portion`;
}

// Travel is in rows. The last entry of every revolution is the best catalog hit.
export function reelMotion(index: number, cycleLength: number) {
  const duration = 1240 + Math.min(index, 5) * 210;
  const revolutions = Math.max(3, Math.round(duration / (66 * cycleLength)));
  return { duration, steps: revolutions * cycleLength - 1 };
}

// Bound the stagger for large meals so the controls stay within reach.
export function ingredientDelay(index: number) {
  return 295 + Math.min(index, 6) * 115;
}

// Keep searches concurrent, but don't reveal the resulting numbers or verification
// until every reel has landed. Activity updates replace a pending search in place.
export function liveToolCount(activity: readonly Pick<DraftActivity, 'kind'>[], settled: number) {
  let searches = 0;
  let lastSearch = -1;
  activity.forEach((event, index) => {
    if (event.kind === 'search') {
      searches++;
      lastSearch = index;
    }
  });
  return { count: searches > settled ? lastSearch + 1 : activity.length, pending: searches > settled };
}
