import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { hasMealResult, type MealSample } from '../mealTiming';

const add: MealSample = {
  id: 1, screen: 'today', label: 'meal-add', start: 10, up: 5, keys: ['a', 'b'],
};
const row = (idempotency_key: string) => ({ idempotency_key });

it('requires every submitted entry and a closed editor even when counts coincide', () => {
  expect(hasMealResult(add, false, [row('a'), row('unrelated')])).toBe(false);
  expect(hasMealResult(add, true, [row('a'), row('b')])).toBe(false);
  expect(hasMealResult(add, false, [row('b'), row('a'), row('older')])).toBe(true);
  expect(hasMealResult({ ...add, keys: [] }, false, [])).toBe(false);
});

it('matches Library results by operation across food groups and distinguishes opening', () => {
  const entries = new Map([['food', [row('b'), row('a')]]]);
  expect(hasMealResult({ ...add, screen: 'library' }, false, entries)).toBe(true);
  const open = { ...add, label: 'meal-open' as const, keys: [] };
  expect(hasMealResult(open, false, [])).toBe(false);
  expect(hasMealResult(open, true, [])).toBe(true);
});

it('fails the release check for a late or missing frame even with a fast JS commit', () => {
  const prefix = 'today-meal-add #2';
  const commit = `${prefix} start\n${prefix} handler-to-commit 12.0ms OK\n`;
  const frame = (ms: number) => `${prefix} release-to-frame ${ms}ms pre-draw 30ms\n`;
  const check = (input: string, ...args: string[]) =>
    spawnSync(process.execPath, ['scripts/check-meal-profile.mjs', ...args], { input }).status;
  expect(check(commit + frame(49), '--suite')).toBe(1);
  expect(check(commit + frame(49))).toBe(0);
  expect(check(commit + frame(50))).toBe(1);
  expect(check(commit + frame(39) + '[interaction] search-to-commit 100.0 ms')).toBe(1);
  expect(check(commit)).toBe(1);
  expect(check(commit + frame(43) + frame(44))).toBe(1);
  expect(check('[input-event] touchend 12 ms')).toBe(1);
});
