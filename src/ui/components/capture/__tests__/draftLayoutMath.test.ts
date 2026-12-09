import { describe, expect, it } from 'vitest';
import { buildRangePresets, formatExpandedCertaintyLine } from '../draftLayoutMath';

describe('draftLayoutMath', () => {
  it('builds unique sorted low/mid/high range presets', () => {
    expect(buildRangePresets({ min_g: 50, max_g: 80 })).toEqual([50, 65, 80]);
    expect(buildRangePresets({ min_g: 50, max_g: 150 })).toEqual([50, 100, 150]);
    expect(buildRangePresets({ min_g: 60, max_g: 60 })).toEqual([60]);
    expect(buildRangePresets({ min_g: 0, max_g: 0 })).toEqual([]);
  });

  it('keeps provenance and the estimate range in the expanded ingredient details', () => {
    expect(
      formatExpandedCertaintyLine({
        sourceLabel: 'USDA',
        isEstimatedSource: true,
        portionCertainty: 'estimated',
        estimateRangeGrams: { min_g: 50, max_g: 80 },
      }),
    ).toBe('AI estimate · 50–80 g');

    expect(
      formatExpandedCertaintyLine({
        sourceLabel: 'USDA',
        isEstimatedSource: false,
        portionCertainty: 'stated',
        estimateRangeGrams: { min_g: 50, max_g: 80 },
      }),
    ).toBe('USDA');
  });
});
