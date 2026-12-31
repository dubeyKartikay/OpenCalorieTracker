import { describe, expect, it } from 'vitest';
import { resolveDayBridge, resolveHistoryWeekBridge, type BridgedDay, type BridgedWeek } from '../diaryBridge';

interface MockDay {
  kcal: number;
  ids: string[];
}

interface MockWeekDay extends MockDay {
  date: string;
}

describe('resolveDayBridge', () => {
  const controller = {};
  const date = '2026-11-23';

  it('returns revision 0 and undefined while initial SQLite read is pending', () => {
    const result = resolveDayBridge<MockDay>({
      controller,
      date,
      revision: 3,
      loaded: undefined,
      bridged: null,
      bridge: () => ({ kcal: 999, ids: ['x'] }),
    });
    expect(result).toEqual({ resolvedRevision: 0, value: undefined, nextBridged: null });
  });

  it('chains rapid consecutive adds forward without reverting to an older SQLite snapshot', () => {
    const d0: MockDay = { kcal: 0, ids: [] };
    const loaded0 = { revision: 0, data: d0 };

    // Add #1 (R0 -> R1)
    const step1 = resolveDayBridge({
      controller,
      date,
      revision: 1,
      loaded: loaded0,
      bridged: null,
      bridge: (_d, fromRev, prev) => fromRev === 0 ? { kcal: prev.kcal + 300, ids: [...prev.ids, 'a'] } : undefined,
    });
    expect(step1.resolvedRevision).toBe(1);
    expect(step1.value).toEqual({ kcal: 300, ids: ['a'] });
    expect(step1.nextBridged?.revision).toBe(1);

    // Add #2 (R1 -> R2) before R1 SQLite read settles
    const step2 = resolveDayBridge({
      controller,
      date,
      revision: 2,
      loaded: loaded0,
      bridged: step1.nextBridged,
      bridge: (_d, fromRev, prev) => fromRev === 1 ? { kcal: prev.kcal + 200, ids: [...prev.ids, 'b'] } : undefined,
    });
    expect(step2.resolvedRevision).toBe(2);
    expect(step2.value).toEqual({ kcal: 500, ids: ['a', 'b'] });
    expect(step2.nextBridged?.revision).toBe(2);

    // SQLite settles at R2 — bridge clears without changing resolvedRevision
    const settled = resolveDayBridge({
      controller,
      date,
      revision: 2,
      loaded: { revision: 2, data: { kcal: 500, ids: ['a', 'b'] } },
      bridged: step2.nextBridged,
      bridge: () => undefined,
    });
    expect(settled).toEqual({
      resolvedRevision: 2,
      value: { kcal: 500, ids: ['a', 'b'] },
      nextBridged: null,
    });
  });

  it('never pairs a stale snapshot with an advanced revision after delete or delete-then-add', () => {
    const d0: MockDay = { kcal: 400, ids: ['a'] };
    const loaded0 = { revision: 0, data: d0 };

    // Delete bumps R0 -> R1 (not an add, so bridge returns undefined)
    const afterDelete = resolveDayBridge({
      controller,
      date,
      revision: 1,
      loaded: loaded0,
      bridged: null,
      bridge: () => undefined,
    });
    expect(afterDelete).toEqual({ resolvedRevision: 0, value: d0, nextBridged: null });

    // Immediate add bumps R1 -> R2 before R1 SQLite settles; bridge expects fromRev === 1
    const afterDeleteThenAdd = resolveDayBridge({
      controller,
      date,
      revision: 2,
      loaded: loaded0,
      bridged: afterDelete.nextBridged,
      bridge: (_d, fromRev, prev) => fromRev === 1 ? { kcal: prev.kcal + 200, ids: [...prev.ids, 'b'] } : undefined,
    });
    expect(afterDeleteThenAdd).toEqual({ resolvedRevision: 0, value: d0, nextBridged: null });

    // Once R2 SQLite settles, revision advances together with the fresh snapshot
    const settled = resolveDayBridge({
      controller,
      date,
      revision: 2,
      loaded: { revision: 2, data: { kcal: 200, ids: ['b'] } },
      bridged: null,
      bridge: () => undefined,
    });
    expect(settled).toEqual({
      resolvedRevision: 2,
      value: { kcal: 200, ids: ['b'] },
      nextBridged: null,
    });
  });

  it('keeps the bridged add snapshot intact when an undo starts before SQLite catches up', () => {
    const loaded0 = { revision: 0, data: { kcal: 0, ids: [] } };
    const bridged1: BridgedDay<MockDay> = { controller, date, revision: 1, data: { kcal: 300, ids: ['a'] } };

    // Undo bumps R1 -> R2 and clears latestAdd
    const pendingUndo = resolveDayBridge({
      controller,
      date,
      revision: 2,
      loaded: loaded0,
      bridged: bridged1,
      bridge: () => undefined,
    });
    expect(pendingUndo.resolvedRevision).toBe(1);
    expect(pendingUndo.value).toEqual({ kcal: 300, ids: ['a'] });
    expect(pendingUndo.nextBridged).toBe(bridged1);
  });

  it('drops stale bridges across day rollover or controller replacement', () => {
    const otherController = {};
    const staleBridge: BridgedDay<MockDay> = { controller, date, revision: 1, data: { kcal: 300, ids: ['a'] } };
    const loaded = { revision: 0, data: { kcal: 0, ids: [] } };

    expect(resolveDayBridge({
      controller,
      date: '2026-11-24',
      revision: 1,
      loaded,
      bridged: staleBridge,
      bridge: () => undefined,
    }).nextBridged).toBeNull();

    expect(resolveDayBridge({
      controller: otherController,
      date,
      revision: 1,
      loaded,
      bridged: staleBridge,
      bridge: () => undefined,
    }).nextBridged).toBeNull();
  });
});

describe('resolveHistoryWeekBridge', () => {
  const controller = {};
  const end = '2026-11-29';
  const makeWeek = (kcal: number, ids: string[]): MockWeekDay[] => [
    { date: '2026-11-23', kcal, ids },
    { date: '2026-11-24', kcal: 0, ids: [] },
  ];

  it('chains rapid adds on a day within the visible week and ignores unrelated dates', () => {
    const loaded0 = { end, revision: 0, days: makeWeek(0, []) };

    // Add on another week does not advance resolvedRevision prematurely
    const unrelated = resolveHistoryWeekBridge({
      controller,
      revision: 1,
      loaded: loaded0,
      bridged: null,
      bridgeDay: () => undefined,
    });
    expect(unrelated).toEqual({ resolvedRevision: 0, days: loaded0.days, nextBridged: null });

    // Rapid add #1 and #2 on 2026-11-23
    const add1 = resolveHistoryWeekBridge({
      controller,
      revision: 1,
      loaded: loaded0,
      bridged: null,
      bridgeDay: (day, fromRev) =>
        day.date === '2026-11-23' && fromRev === 0 ? { ...day, kcal: day.kcal + 250, ids: [...day.ids, 'e1'] } : undefined,
    });
    expect(add1.resolvedRevision).toBe(1);
    expect(add1.days?.[0]).toEqual({ date: '2026-11-23', kcal: 250, ids: ['e1'] });

    const add2 = resolveHistoryWeekBridge({
      controller,
      revision: 2,
      loaded: loaded0,
      bridged: add1.nextBridged,
      bridgeDay: (day, fromRev) =>
        day.date === '2026-11-23' && fromRev === 1 ? { ...day, kcal: day.kcal + 150, ids: [...day.ids, 'e2'] } : undefined,
    });
    expect(add2.resolvedRevision).toBe(2);
    expect(add2.days?.[0]).toEqual({ date: '2026-11-23', kcal: 400, ids: ['e1', 'e2'] });

    // Switching to another week drops the previous week's bridge
    const otherWeek: BridgedWeek<MockWeekDay> | null = add2.nextBridged;
    const switched = resolveHistoryWeekBridge({
      controller,
      revision: 2,
      loaded: { end: '2026-11-22', revision: 2, days: [{ date: '2026-11-16', kcal: 100, ids: ['p'] }] },
      bridged: otherWeek,
      bridgeDay: () => undefined,
    });
    expect(switched.resolvedRevision).toBe(2);
    expect(switched.nextBridged).toBeNull();
  });
});
