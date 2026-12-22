import { describe, expect, it } from 'vitest';
import {
  buildRangePresets,
  COMPACT_PROMPT_HEIGHT,
  computePromptFieldHeight,
  EXPANDED_PROMPT_MAX_HEIGHT,
  EXPANDED_PROMPT_MIN_HEIGHT,
  formatExpandedCertaintyLine,
  ingredientDelay,
  liveToolCount,
  reelMotion,
  shouldExpandPromptField,
  suggestDraft,
} from '../draftLayoutMath';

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

describe('in-place prompt expansion', () => {
  it('keeps a single line compact even when the AI action is highlighted', () => {
    expect(suggestDraft('corn chips', [], false)).toBe(true);
    for (const query of ['roti', 'corn chips', 'chicken breast', '200 kcal', 'roti, dal', 'chai with biscuit']) {
      expect(shouldExpandPromptField(query, 44)).toBe(false);
    }
    expect(computePromptFieldHeight(false, 44)).toBe(COMPACT_PROMPT_HEIGHT);
  });

  it('expands for actual wrapping or an explicit line break including a trailing return', () => {
    expect(shouldExpandPromptField('chai with biscuit', 64)).toBe(true);
    expect(shouldExpandPromptField('chai\n', 44)).toBe(true);
    expect(shouldExpandPromptField('chai\nbiscuit', 44)).toBe(true);
  });

  it('shrinks when edits bring the text back to one line', () => {
    expect(shouldExpandPromptField('masala chai', 64)).toBe(true);
    expect(shouldExpandPromptField('masala chai', 42)).toBe(false);
    expect(shouldExpandPromptField('', 64)).toBe(false);
    expect(shouldExpandPromptField('   ', 64)).toBe(false);
  });

  it('bounds expanded height cleanly between min and max', () => {
    expect(computePromptFieldHeight(true, 42)).toBe(EXPANDED_PROMPT_MIN_HEIGHT);
    expect(computePromptFieldHeight(true, 100)).toBe(106);
    expect(computePromptFieldHeight(true, 260)).toBe(EXPANDED_PROMPT_MAX_HEIGHT);
  });
});

describe('draft motion', () => {
  it('lands on the top match after multiple rotations, even with a single result', () => {
    for (let length = 2; length <= 6; length++) {
      const { steps } = reelMotion(0, length);
      expect(steps).toBeGreaterThanOrEqual(3 * length - 1);
      expect(steps % length).toBe(length - 1);
    }
  });

  it('staggers landings and ingredients while bounding the delay for long meals', () => {
    expect(reelMotion(1, 2).duration).toBeGreaterThan(reelMotion(0, 6).duration);
    expect(reelMotion(30, 6).duration).toBeLessThan(2500);
    expect(ingredientDelay(1)).toBeGreaterThan(ingredientDelay(0));
    expect(ingredientDelay(30)).toBeLessThan(1000);
  });

  it('opens the next search as soon as it arrives and waits for its own reels', () => {
    const search = { kind: 'search' } as const;
    const calculate = { kind: 'calculate' } as const;
    expect(liveToolCount([search], 1)).toEqual({ count: 1, pending: false });
    expect(liveToolCount([search, search], 1)).toEqual({ count: 2, pending: true });
    expect(liveToolCount([search, search, calculate], 1)).toEqual({ count: 2, pending: true });
    expect(liveToolCount([search, search, calculate], 2)).toEqual({ count: 3, pending: false });
  });

  it('keeps fast results behind live searches and exposes the full trace on landing', () => {
    const events = [{ kind: 'search' }, { kind: 'search' }, { kind: 'calculate' }, { kind: 'verify' }] as const;
    expect(liveToolCount(events, 0)).toEqual({ pending: true, count: 2 });
    expect(liveToolCount(events, 1)).toEqual({ pending: true, count: 2 });
    expect(liveToolCount(events, 2)).toEqual({ pending: false, count: 4 });
    expect(liveToolCount(events.slice(2), 0)).toEqual({ pending: false, count: 2 });
    expect(liveToolCount(events.slice(0, 1), 0).pending).toBe(true);
  });
});
