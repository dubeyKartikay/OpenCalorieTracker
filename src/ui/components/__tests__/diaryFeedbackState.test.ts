import { describe, expect, it } from 'vitest';
import { getCounterRollPlan, resolveDiaryFeedbackDecision, type FeedbackDayLike, type FeedbackEntryLike } from '../diaryFeedbackState';

const makeDay = (ids: string[]): FeedbackDayLike => ({
  day: { entries: ids.map(id => ({ id })) },
});

describe('resolveDiaryFeedbackDecision', () => {
  const date = '2026-11-23';
  const entryA: FeedbackEntryLike = { id: 'a', meal: 'Breakfast' };
  const entryB: FeedbackEntryLike = { id: 'b', meal: 'Lunch' };

  it('does not animate on initial mount when prior day is undefined', () => {
    const decision = resolveDiaryFeedbackDecision({
      focused: true,
      reduced: false,
      date,
      revision: 1,
      day: makeDay(['a']),
      prior: { date, revision: 0, day: undefined },
      added: [entryA],
      undoKind: 'add',
      alreadyPresented: false,
      hasActiveFeedback: false,
    });
    expect(decision).toEqual({ kind: 'clear' });
  });

  it('starts feedback on a confirmed addition containing the new entries', () => {
    const previous = makeDay([]);
    const decision = resolveDiaryFeedbackDecision({
      focused: true,
      reduced: false,
      date,
      revision: 1,
      day: makeDay(['a', 'b']),
      prior: { date, revision: 0, day: previous },
      added: [entryA, entryB],
      undoKind: 'add',
      alreadyPresented: false,
      hasActiveFeedback: false,
    });
    expect(decision).toEqual({
      kind: 'start',
      added: [entryA, entryB],
      previous,
      meals: new Set(['Breakfast', 'Lunch']),
    });
  });

  it('suppresses feedback when day does not yet include the added entry IDs', () => {
    const decision = resolveDiaryFeedbackDecision({
      focused: true,
      reduced: false,
      date,
      revision: 2,
      day: makeDay([]),
      prior: { date, revision: 1, day: makeDay(['a']) },
      added: [entryB],
      undoKind: 'add',
      alreadyPresented: false,
      hasActiveFeedback: false,
    });
    expect(decision).toEqual({ kind: 'clear' });
  });

  it('suppresses feedback on date switches, reduced motion, blur, duplicate presentation, and non-add updates', () => {
    const base = {
      focused: true,
      reduced: false,
      date,
      revision: 1,
      day: makeDay(['a']),
      prior: { date, revision: 0, day: makeDay([]) },
      added: [entryA],
      undoKind: 'add',
      alreadyPresented: false,
      hasActiveFeedback: false,
    };

    expect(resolveDiaryFeedbackDecision({ ...base, prior: { date: '2026-11-22', revision: 0, day: makeDay([]) } })).toEqual({ kind: 'clear' });
    expect(resolveDiaryFeedbackDecision({ ...base, reduced: true })).toEqual({ kind: 'clear' });
    expect(resolveDiaryFeedbackDecision({ ...base, focused: false })).toEqual({ kind: 'clear' });
    expect(resolveDiaryFeedbackDecision({ ...base, alreadyPresented: true })).toEqual({ kind: 'clear' });
    expect(resolveDiaryFeedbackDecision({ ...base, undoKind: 'delete' })).toEqual({ kind: 'clear' });
    expect(resolveDiaryFeedbackDecision({ ...base, undoKind: undefined })).toEqual({ kind: 'clear' });
  });

  it('clears active feedback on undo/delete, blur, or reduced motion, and keeps it on same-revision re-renders', () => {
    const sameRev = {
      focused: true,
      reduced: false,
      date,
      revision: 1,
      day: makeDay(['a']),
      prior: { date, revision: 1, day: makeDay(['a']) },
      added: undefined,
      undoKind: 'add',
      alreadyPresented: true,
      hasActiveFeedback: true,
    };
    expect(resolveDiaryFeedbackDecision(sameRev)).toEqual({ kind: 'keep' });
    expect(resolveDiaryFeedbackDecision({ ...sameRev, focused: false })).toEqual({ kind: 'clear' });
    expect(resolveDiaryFeedbackDecision({ ...sameRev, reduced: true })).toEqual({ kind: 'clear' });
    // Undo advances revision with no additions
    expect(resolveDiaryFeedbackDecision({
      ...sameRev,
      revision: 2,
      day: makeDay([]),
      undoKind: undefined,
    })).toEqual({ kind: 'clear' });
  });

  it('supports consecutive add transitions D0 -> D1 -> D2', () => {
    const d0 = makeDay([]);
    const d1 = makeDay(['a']);
    const d2 = makeDay(['a', 'b']);

    const first = resolveDiaryFeedbackDecision({
      focused: true,
      reduced: false,
      date,
      revision: 1,
      day: d1,
      prior: { date, revision: 0, day: d0 },
      added: [entryA],
      undoKind: 'add',
      alreadyPresented: false,
      hasActiveFeedback: false,
    });
    expect(first).toEqual({ kind: 'start', added: [entryA], previous: d0, meals: new Set(['Breakfast']) });

    const second = resolveDiaryFeedbackDecision({
      focused: true,
      reduced: false,
      date,
      revision: 2,
      day: d2,
      prior: { date, revision: 1, day: d1 },
      added: [entryB],
      undoKind: 'add',
      alreadyPresented: false,
      hasActiveFeedback: true,
    });
    expect(second).toEqual({ kind: 'start', added: [entryB], previous: d1, meals: new Set(['Lunch']) });
  });
});

describe('getCounterRollPlan', () => {
  it('skips outgoing column roll for initial dashes and shorter replacements', () => {
    expect(getCounterRollPlan({ from: '—', to: '221', value: 221, previous: null })).toEqual({
      roll: false,
      direction: 1,
      align: 'left',
    });
    expect(getCounterRollPlan({ from: '1,000', to: '950', value: 950, previous: 1000 })).toEqual({
      roll: false,
      direction: -1,
      align: 'left',
    });
  });

  it('rolls equal or wider strings and matches horizontal text alignment', () => {
    expect(getCounterRollPlan({ from: '8', to: '15', value: 15, previous: 8 })).toEqual({
      roll: true,
      direction: 1,
      align: 'left',
    });
    expect(getCounterRollPlan({ from: '221', to: '442', value: 442, previous: 221, textAlign: 'right' })).toEqual({
      roll: true,
      direction: 1,
      align: 'right',
    });
    expect(getCounterRollPlan({ from: '1,599', to: '1,157', value: 1157, previous: 1599, textAlign: 'left' })).toEqual({
      roll: true,
      direction: -1,
      align: 'left',
    });
  });
});
