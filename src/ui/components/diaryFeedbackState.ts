export interface FeedbackEntryLike {
  id: string;
  meal: string;
}

export interface FeedbackDayLike {
  day: { entries: readonly { id: string }[] } | null;
}

export interface FeedbackPrior<TDay extends FeedbackDayLike> {
  date: string;
  revision: number;
  day: TDay | undefined;
}

export type DiaryFeedbackDecision<TDay extends FeedbackDayLike, TEntry extends FeedbackEntryLike> =
  | { kind: 'keep' }
  | { kind: 'clear' }
  | { kind: 'start'; added: TEntry[]; previous: TDay; meals: Set<string> };

export function resolveDiaryFeedbackDecision<
  TDay extends FeedbackDayLike,
  TEntry extends FeedbackEntryLike,
>({
  focused,
  reduced,
  date,
  revision,
  day,
  prior,
  added,
  undoKind,
  alreadyPresented,
  hasActiveFeedback,
}: {
  focused: boolean;
  reduced: boolean;
  date: string;
  revision: number;
  day: TDay | undefined;
  prior: FeedbackPrior<TDay>;
  added: TEntry[] | undefined;
  undoKind: string | undefined;
  alreadyPresented: boolean;
  hasActiveFeedback: boolean;
}): DiaryFeedbackDecision<TDay, TEntry> {
  const changed = prior.revision !== revision || prior.date !== date;
  if (!changed) {
    return hasActiveFeedback && (!focused || reduced) ? { kind: 'clear' } : { kind: 'keep' };
  }
  if (!focused || reduced || !day || !prior.day || prior.date !== date) {
    return { kind: 'clear' };
  }
  if (!added || added.length === 0 || alreadyPresented || undoKind !== 'add') {
    return { kind: 'clear' };
  }
  const currentEntries = day.day?.entries;
  if (!currentEntries || !added.every(entry => currentEntries.some(current => current.id === entry.id))) {
    return { kind: 'clear' };
  }
  return {
    kind: 'start',
    added,
    previous: prior.day,
    meals: new Set(added.map(entry => entry.meal)),
  };
}

export interface CounterRollPlan {
  roll: boolean;
  direction: -1 | 1;
  align: 'left' | 'right' | 'center';
}

export function getCounterRollPlan({
  from,
  to,
  value,
  previous,
  textAlign,
}: {
  from: string;
  to: string;
  value: number | null | undefined;
  previous: number | null | undefined;
  textAlign?: 'auto' | 'left' | 'right' | 'center' | 'justify' | 'start' | 'end' | undefined;
}): CounterRollPlan {
  return {
    // A first reading or a shorter string has no outgoing column to roll through.
    roll: from !== '—' && from.length <= to.length,
    direction: (value ?? 0) < (previous ?? 0) ? -1 : 1,
    align: textAlign === 'right' || textAlign === 'end' ? 'right' : textAlign === 'center' ? 'center' : 'left',
  };
}
