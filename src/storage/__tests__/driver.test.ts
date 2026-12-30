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
