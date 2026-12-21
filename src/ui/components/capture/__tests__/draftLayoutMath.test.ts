import { describe, expect, it } from 'vitest';
import { buildRangePresets, formatExpandedCertaintyLine, suggestDraft } from '../draftLayoutMath';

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

describe('AI handoff', () => {
  const weak = { matchTier: 3, matchClass: 8 } as const;
  const long = 'Roasted red pepper and tomato soup with garlic croutons';
  it('keeps short, exact, corrected and nutrient searches quiet', () => {
    expect(suggestDraft('ro', [], false)).toBe(false);
    expect(suggestDraft(long, [weak, { matchTier: 0, matchClass: 1 }], false)).toBe(false);
    expect(suggestDraft('platain', [{ matchTier: 3, matchClass: 6 }], false)).toBe(false);
    expect(suggestDraft(long, [{ matchTier: 3, matchedVia: 'intent' }], false)).toBe(false);
  });
  it('waits for current results before emphasizing weak matches or long descriptions', () => {
    expect(suggestDraft(long, [], true)).toBe(false);
    expect(suggestDraft(long, [{ matchTier: 2, matchClass: 4 }], false)).toBe(true);
    expect(suggestDraft('roti, dal', [weak], false)).toBe(true);
    expect(suggestDraft('roti, dal', [], false)).toBe(true);
  });
});
