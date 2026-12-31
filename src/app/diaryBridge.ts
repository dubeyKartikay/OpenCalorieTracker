export interface RevisionedDay<T> {
  revision: number;
  data: T;
}

export interface BridgedDay<T> {
  controller: object;
  date: string;
  revision: number;
  data: T;
}

/**
 * Keeps the rendered diary snapshot and its revision locked together.
 * Consecutive adds chain forward from the latest bridged snapshot while
 * SQLite reloads catch up, and non-add writes never pair stale data with
 * a newer revision.
 */
export function resolveDayBridge<T>({
  controller,
  date,
  revision,
  loaded,
  bridged,
  bridge,
}: {
  controller: object;
  date: string;
  revision: number;
  loaded: RevisionedDay<T> | undefined;
  bridged: BridgedDay<T> | null;
  bridge: (date: string, fromRevision: number, previous: T) => T | undefined;
}): {
  resolvedRevision: number;
  value: T | undefined;
  nextBridged: BridgedDay<T> | null;
} {
  if (!loaded) {
    return { resolvedRevision: 0, value: undefined, nextBridged: null };
  }
  const validBridged =
    bridged &&
    bridged.controller === controller &&
    bridged.date === date &&
    bridged.revision > loaded.revision &&
    bridged.revision <= revision
      ? bridged
      : null;
  const base = validBridged ?? loaded;
  if (base.revision !== revision) {
    const updated = bridge(date, base.revision, base.data);
    if (updated !== undefined) {
      const nextBridged: BridgedDay<T> = { controller, date, revision, data: updated };
      return { resolvedRevision: revision, value: updated, nextBridged };
    }
  }
  return { resolvedRevision: base.revision, value: base.data, nextBridged: validBridged };
}

export interface RevisionedWeek<TDay extends { date: string }> {
  end: string;
  revision: number;
  days: TDay[];
}

export interface BridgedWeek<TDay extends { date: string }> extends RevisionedWeek<TDay> {
  controller: object;
}

export function resolveHistoryWeekBridge<TDay extends { date: string }>({
  controller,
  revision,
  loaded,
  bridged,
  bridgeDay,
}: {
  controller: object;
  revision: number;
  loaded: RevisionedWeek<TDay> | undefined;
  bridged: BridgedWeek<TDay> | null;
  bridgeDay: (day: TDay, fromRevision: number) => TDay | undefined;
}): {
  resolvedRevision: number;
  days: TDay[] | undefined;
  nextBridged: BridgedWeek<TDay> | null;
} {
  if (!loaded) {
    return { resolvedRevision: 0, days: undefined, nextBridged: null };
  }
  const validBridged =
    bridged &&
    bridged.controller === controller &&
    bridged.end === loaded.end &&
    bridged.revision > loaded.revision &&
    bridged.revision <= revision
      ? bridged
      : null;
  const base = validBridged ?? loaded;
  if (base.revision !== revision) {
    let bridgedAny = false;
    const nextDays = base.days.map(day => {
      const updated = bridgeDay(day, base.revision);
      if (!updated) return day;
      bridgedAny = true;
      return updated;
    });
    if (bridgedAny) {
      const nextBridged: BridgedWeek<TDay> = { controller, end: base.end, revision, days: nextDays };
      return { resolvedRevision: revision, days: nextDays, nextBridged };
    }
  }
  return { resolvedRevision: base.revision, days: base.days, nextBridged: validBridged };
}
