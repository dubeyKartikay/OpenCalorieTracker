import { number } from '../../format';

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
