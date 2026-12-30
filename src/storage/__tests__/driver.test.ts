import type { SQLiteDatabase } from 'expo-sqlite';
import { expect, it, vi } from 'vitest';
import { createExpoSqliteDriver } from '../driver';

it('reuses transactional statements, evicts failures and finalizes before close', async () => {
  const executeAsync = vi.fn(async (_value: number) => ({ changes: 1, lastInsertRowId: 1 }));
  const finalizeAsync = vi.fn(async () => {});
  const prepareAsync = vi.fn(async () => ({ executeAsync, finalizeAsync }));
  const closeAsync = vi.fn(async () => {});
  const execAsync = vi.fn(async (_sql: string) => {});
  const db = createExpoSqliteDriver({ prepareAsync, execAsync, closeAsync } as unknown as SQLiteDatabase);
  const sql = 'INSERT INTO test VALUES (?)';
  const write = (value: number) => db.withTransactionAsync(tx => tx.runAsync(sql, value));

  await db.prepareWritesAsync!([sql]);
  await write(1);
  await db.prepareWritesAsync!([sql]);
  await write(2);
  expect(prepareAsync).toHaveBeenCalledTimes(1);
  expect(executeAsync.mock.calls).toEqual([[1], [2]]);
  executeAsync.mockRejectedValueOnce(new Error('constraint'));
  await expect(write(3)).rejects.toThrow('constraint');
  expect(finalizeAsync).toHaveBeenCalledTimes(1);
  expect(execAsync).toHaveBeenLastCalledWith('ROLLBACK');
  await db.prepareWritesAsync!([sql]);
  await write(4);
  expect(prepareAsync).toHaveBeenCalledTimes(2);
  await db.closeAsync();
  expect(finalizeAsync).toHaveBeenCalledTimes(2);
  expect(finalizeAsync.mock.invocationCallOrder[1]).toBeLessThan(closeAsync.mock.invocationCallOrder[0]!);
});

it('preserves SQL execution errors when eviction finalization fails and settles all finalizers before close', async () => {
  const order: string[] = [];
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
  const failingFinalize = vi.fn(async () => {
    order.push('fail-finalize');
    throw new Error('finalize boom');
  });
  const delayedFinalize = vi.fn(async () => {
    await secondGate;
    order.push('delayed-finalize');
  });
  const executeAsync = vi.fn(async () => { throw new Error('original sql constraint'); });
  const prepareAsync = vi.fn()
    .mockResolvedValueOnce({ executeAsync, finalizeAsync: failingFinalize })
    .mockResolvedValueOnce({ executeAsync: vi.fn(async () => ({ changes: 1, lastInsertRowId: 1 })), finalizeAsync: failingFinalize })
    .mockResolvedValueOnce({ executeAsync: vi.fn(async () => ({ changes: 1, lastInsertRowId: 1 })), finalizeAsync: delayedFinalize });
  const closeAsync = vi.fn(async () => { order.push('db-close'); });
  const execAsync = vi.fn(async (_sql: string) => {});
  const db = createExpoSqliteDriver({ prepareAsync, execAsync, closeAsync } as unknown as SQLiteDatabase);

  // Eviction failure must not mask the original SQL error.
  await db.prepareWritesAsync!(['INSERT INTO a VALUES (?)']);
  await expect(db.withTransactionAsync(tx => tx.runAsync('INSERT INTO a VALUES (?)', 1)))
    .rejects.toThrow('original sql constraint');

  // On closeAsync, all finalizers must settle BEFORE db.closeAsync() runs, and errors surface afterward.
  await db.prepareWritesAsync!(['INSERT INTO b VALUES (?)', 'INSERT INTO c VALUES (?)']);
  const closing = db.closeAsync();
  await Promise.resolve();
  await Promise.resolve();
  expect(closeAsync).not.toHaveBeenCalled();
  releaseSecond();
  await expect(closing).rejects.toThrow('finalize boom');
  expect(order.slice(-3)).toEqual(['fail-finalize', 'delayed-finalize', 'db-close']);
});
