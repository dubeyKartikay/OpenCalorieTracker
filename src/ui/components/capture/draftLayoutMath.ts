import type { DraftActivity } from '../../../ai';
import { number } from '../../format';
import type { SearchCandidate } from '../../../catalog';

export const COMPACT_PROMPT_HEIGHT = 44;
export const EXPANDED_PROMPT_MIN_HEIGHT = 76;
export const EXPANDED_PROMPT_MAX_HEIGHT = 160;
const DEFAULT_PROMPT_LINE_HEIGHT = 22;
const PROMPT_VERTICAL_INSET = 20;

/** Minimum measured content height that indicates a wrapped second line for the current text scale. */
export function promptWrapThreshold(singleLineHeight = COMPACT_PROMPT_HEIGHT): number {
  const baseline = Number.isFinite(singleLineHeight) && singleLineHeight > 0
    ? Math.max(COMPACT_PROMPT_HEIGHT, Math.ceil(singleLineHeight))
    : COMPACT_PROMPT_HEIGHT;
  const estimatedLine = Math.max(DEFAULT_PROMPT_LINE_HEIGHT, baseline - PROMPT_VERTICAL_INSET);
  return baseline + Math.max(8, Math.round(estimatedLine * 0.4));
}

// The draft suggestion affects the action only. Give the editor more space only
// when its contents occupy another line, and shrink again after a deletion.
export function shouldExpandPromptField(
  text: string,
  contentHeight: number,
  singleLineHeight = COMPACT_PROMPT_HEIGHT,
): boolean {
  return text.includes('\n') || (
    text.trim().length > 0
    && Number.isFinite(contentHeight)
    && contentHeight >= promptWrapThreshold(singleLineHeight)
  );
}

/** Target height for the in-place growing top field, bounded so results stay visible underneath. */
export function computePromptFieldHeight(
  expanded: boolean,
  contentHeight: number,
  singleLineHeight = COMPACT_PROMPT_HEIGHT,
): number {
  const compactHeight = Number.isFinite(singleLineHeight) && singleLineHeight > 0
    ? Math.max(COMPACT_PROMPT_HEIGHT, Math.ceil(singleLineHeight))
    : COMPACT_PROMPT_HEIGHT;
  const measured = Number.isFinite(contentHeight) && contentHeight > 0
    ? Math.ceil(contentHeight)
    : compactHeight;
  if (!expanded) return compactHeight;
  const minExpanded = Math.max(EXPANDED_PROMPT_MIN_HEIGHT, compactHeight + 24);
  const maxExpanded = Math.max(EXPANDED_PROMPT_MAX_HEIGHT, minExpanded + 48);
  return Math.max(minExpanded, Math.min(maxExpanded, measured + 6));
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
  const duration = 1490 + Math.min(index, 5) * 180;
  const revolutions = Math.max(3, Math.round(duration / (66 * cycleLength)));
  return { duration, steps: revolutions * cycleLength - 1 };
}

// Give zero-match searches a brief pending-to-empty spin before settling on "No matches".
export function emptyReelMotion(index: number) {
  const duration = 680 + Math.min(index, 5) * 140;
  return { duration, steps: 5 };
}

// Bound the stagger for large meals so the controls stay within reach.
export function ingredientDelay(index: number) {
  return 295 + Math.min(index, 6) * 115;
}

export function searchActivityLabel(event: Extract<DraftActivity, { kind: 'search' }>, settled: boolean) {
  const name = event.tool === 'search_open_food_facts' ? 'Open Food Facts' : `${event.tool ?? 'catalog'}(${event.rows.length})`;
  if (!settled) return { name, badge: `scanning ${event.rows.length}…`, unavailable: false };
  if (event.rows.some(row => row.unavailable)) return { name, badge: 'unavailable', unavailable: true };
  const hits = event.rows.reduce((n, row) => n + (row.candidates?.length ?? 0), 0);
  return { name, badge: hits === 1 ? '1 hit' : `${hits} hits`, unavailable: false };
}

// Pace live search batches one at a time so earlier spinning reels stay in view
// until they settle, and hold downstream calculate/verify cards until every reel lands.
export function liveToolCount(activity: readonly Pick<DraftActivity, 'kind'>[], settled: number) {
  let searches = 0;
  for (let index = 0; index < activity.length; index++) {
    if (activity[index]!.kind === 'search') {
      searches++;
      if (searches > settled) {
        return { count: index + 1, pending: true };
      }
    }
  }
  return { count: activity.length, pending: false };
}
