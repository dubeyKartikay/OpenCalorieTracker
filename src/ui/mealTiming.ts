export type MealSample = {
  id: number;
  screen: 'today' | 'history' | 'library';
  label: 'meal-open' | 'meal-add';
  start: number;
  up: number;
  keys: string[];
};

type Entry = { idempotency_key: string };
export type MealEntries = readonly Entry[] | ReadonlyMap<string, readonly Entry[]>;

export function hasMealResult(sample: MealSample, open: boolean, entries: MealEntries) {
  if (sample.label === 'meal-open') return open;
  if (open || !sample.keys.length) return false;
  const rows: readonly Entry[] = Array.isArray(entries) ? entries : [...entries.values()].flat();
  return sample.keys.every(key => rows.some(row => row.idempotency_key === key));
}
