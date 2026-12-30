import type { SQLiteDatabase, SQLiteStatement } from 'expo-sqlite';

export type SqlValue = string | number | null | Uint8Array;
export interface SqlRunResult { changes: number; lastInsertRowId: number }
export interface SqlDatabase {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: SqlValue[]): Promise<SqlRunResult>;
  /** Optional hint for a small set of fixed, parameterized writes. */
  prepareWritesAsync?(statements: readonly string[]): Promise<void>;
  getFirstAsync<T>(sql: string, ...params: SqlValue[]): Promise<T | null>;
  getAllAsync<T>(sql: string, ...params: SqlValue[]): Promise<T[]>;
  /** Use the supplied handle inside the callback. All other calls wait for commit/rollback. */
  withTransactionAsync<T>(task: (tx: SqlDatabase) => Promise<T>): Promise<T>;
  closeAsync(): Promise<void>;
}
export type RawSqlDatabase = Omit<SqlDatabase, 'withTransactionAsync'>;

/** Serializes transactions AND ordinary queries to prevent async callers joining another transaction. */
export function serializeDatabase(raw: RawSqlDatabase): SqlDatabase {
  let tail = Promise.resolve();
  let savepoint = 0;
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = tail.then(task);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }
  const { prepareWritesAsync, ...operations } = raw;
  const tx: SqlDatabase = {
    ...operations,
    async withTransactionAsync(task) {
      const name = `nested_${++savepoint}`;
      await raw.execAsync(`SAVEPOINT ${name}`);
      try {
        const value = await task(tx);
        await raw.execAsync(`RELEASE ${name}`);
        return value;
      } catch (error) {
        await raw.execAsync(`ROLLBACK TO ${name}; RELEASE ${name}`);
        throw error;
      }
    },
  };
  return {
    ...(prepareWritesAsync && {
      prepareWritesAsync: (statements: readonly string[]) => enqueue(() => prepareWritesAsync(statements)),
    }),
    execAsync: (sql) => enqueue(() => raw.execAsync(sql)),
    runAsync: (sql, ...params) => enqueue(() => raw.runAsync(sql, ...params)),
    getFirstAsync: <T>(sql: string, ...params: SqlValue[]) => enqueue(() => raw.getFirstAsync<T>(sql, ...params)),
    getAllAsync: <T>(sql: string, ...params: SqlValue[]) => enqueue(() => raw.getAllAsync<T>(sql, ...params)),
    closeAsync: () => enqueue(() => raw.closeAsync()),
    withTransactionAsync: (task) => enqueue(async () => {
      await raw.execAsync('BEGIN');
      try {
        const value = await task(tx);
        await raw.execAsync('COMMIT');
        return value;
      } catch (error) {
        await raw.execAsync('ROLLBACK');
        throw error;
      }
    }),
  };
}

export function createExpoSqliteDriver(db: SQLiteDatabase): SqlDatabase {
  // A borrowed statement must never be shared between concurrent operations
  // within one transaction. All other calls already pass through the queue.
  const idle = new Map<string, SQLiteStatement>();
  return serializeDatabase({
    async prepareWritesAsync(statements) {
      for (const sql of statements) {
        if (idle.size < 3 && !idle.has(sql)) idle.set(sql, await db.prepareAsync(sql));
      }
    },
    async runAsync(sql, ...params) {
      const statement = idle.get(sql);
      if (!statement) return db.runAsync(sql, ...params);
      idle.delete(sql);
      let threw = false;
      try {
        const { changes, lastInsertRowId } = await statement.executeAsync(...params);
        idle.set(sql, statement);
        return { changes, lastInsertRowId };
      } catch (error) {
        threw = true;
        throw error;
      } finally {
        if (idle.get(sql) !== statement) {
          try {
            await statement.finalizeAsync();
          } catch (finalizeError) {
            if (!threw) throw finalizeError;
          }
        }
      }
    },
    execAsync: (sql) => db.execAsync(sql),
    getFirstAsync: <T>(sql: string, ...params: SqlValue[]) => db.getFirstAsync<T>(sql, ...params),
    getAllAsync: <T>(sql: string, ...params: SqlValue[]) => db.getAllAsync<T>(sql, ...params),
    async closeAsync() {
      const statements = [...idle.values()];
      idle.clear();
      const settled = await Promise.allSettled(statements.map(statement => statement.finalizeAsync()));
      await db.closeAsync();
      const failed = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
  });
}
