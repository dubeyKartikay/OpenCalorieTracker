import { number } from '../../format';
import type { SearchCandidate } from '../../../catalog';

export const COMPACT_PROMPT_HEIGHT = 44;
export const EXPANDED_PROMPT_MIN_HEIGHT = 76;
export const EXPANDED_PROMPT_MAX_HEIGHT = 160;
const WRAP_HEIGHT_THRESHOLD = 52;

const CONNECTOR_RE = /\b(with|and|plus)\b/i;
const DELIMITER_RE = /\S\s*[,+&]\s*\S/;
const QUANTITY_RE = /\b\d+(?:\.\d+)?\s*(?:g|kg|ml|l|oz|lb|cup|cups|bowl|bowls|slice|slices|piece|pieces|roti|rotis|egg|eggs|biscuit|biscuits|tsp|tbsp|serving|servings|katori|plate|plates|glass|glasses)?\b/gi;

/** Detect multi-food or sentence-like prompts that benefit from an expanded multiline editor. */
export function looksLikeDescriptivePrompt(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (text.includes('\n')) return true;
  if (trimmed.length >= 34) return true;
  if (DELIMITER_RE.test(trimmed)) return true;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 3 && CONNECTOR_RE.test(trimmed)) return true;
  const quantities = trimmed.match(QUANTITY_RE);
  if (quantities && quantities.length >= 2) return true;
  return false;
}

/**
 * Decide when the single top meal field should grow in place into a multiline editor.
 * Never submits or disables local search — it only gives comfortable editing space when
 * the prompt wraps, contains a newline, or looks like a meal description.
 */
export function shouldExpandPromptField(
  text: string,
  contentHeight: number,
  suggested: boolean,
  alreadyExpanded: boolean,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (text.includes('\n')) return true;
  if (contentHeight >= WRAP_HEIGHT_THRESHOLD) return true;
  if (suggested) return true;
  if (looksLikeDescriptivePrompt(trimmed)) return true;
  // Hysteresis: stay comfortably expanded while editing until cleared or shortened to a brief single token.
  if (alreadyExpanded && (trimmed.length >= 12 || /\s/.test(trimmed))) return true;
  return false;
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
