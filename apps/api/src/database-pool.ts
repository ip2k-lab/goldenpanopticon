import type { Pool, PoolConfig, QueryResult } from 'pg';
import { opsLog } from './telemetry-log.js';

/** One administrator-sized pool shared by every public catalog. */
export function servingPoolConfig(connectionString: string, env: NodeJS.ProcessEnv = process.env): PoolConfig {
  const value = env.SERVING_DATABASE_POOL_MAX ?? '4';
  if (!/^(?:[1-9]|1[0-6])$/.test(value))
    throw new Error('SERVING_DATABASE_POOL_MAX must be an integer from 1 to 16');
  return {
    connectionString,
    max: Number(value),
    options: '-c default_transaction_read_only=on -c statement_timeout=5000 -c search_path=pg_catalog',
  };
}

/**
 * Runs one statement in a read-only transaction with JIT off. Multi-view reader
 * queries on the serving overlay carry large cost estimates (CTEs have no row
 * estimates), so PostgreSQL JIT-compiles them, and compiling can cost more than
 * the query: 480 ms against 5 ms for a transcript page on PostgreSQL 17.
 */
export async function readOnlyNoJitQuery(pool: Pool, sql: string, values: unknown[]): Promise<Pick<QueryResult, 'rows'>> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL jit=off');
    const result = await client.query(sql, values);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}

/**
 * Report when a request must queue for a connection: every client is checked out.
 * `pool.query` acquires through `pool.connect`, so one wrapper sees both paths.
 * Behaviour is unchanged (the pool still waits without a connect timeout); this only logs.
 */
export function observePoolSaturation(pool: Pool, max: number): Pool {
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  pool.connect = ((...args: unknown[]) => {
    if (pool.totalCount >= max && pool.idleCount === 0)
      opsLog('db.pool.saturated', { max, waiting: Math.min(100000, pool.waitingCount + 1) });
    return connect(...args);
  }) as Pool['connect'];
  return pool;
}
