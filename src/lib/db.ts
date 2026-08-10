import { Pool, type PoolClient, types } from 'pg';
import { databaseUrl } from './env';

// pg returns int8/numeric as strings to avoid precision loss. Our only bigint is
// booking_events.id, which is nowhere near 2^53, so parsing it is safe and makes
// the JSON responses cleaner.
types.setTypeParser(types.builtins.INT8, (value) => Number.parseInt(value, 10));

declare global {
  // Next dev server hot-reloads modules; without this we leak a pool per reload.
  // eslint-disable-next-line no-var
  var __ottodotPool: Pool | undefined;
}

/**
 * Lazily created, so that importing this module never opens a socket. `next
 * build` imports every route to collect page data, and a pool constructed at
 * module scope would try to reach Postgres during the build.
 */
export function getPool(): Pool {
  if (globalThis.__ottodotPool) return globalThis.__ottodotPool;

  const pool = new Pool({
    connectionString: databaseUrl(),
    // The concurrency tests open many simultaneous transactions on purpose.
    max: 20,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  });

  globalThis.__ottodotPool = pool;
  return pool;
}

// `object` rather than `Record<string, unknown>`: interfaces have no implicit
// index signature, so the stricter constraint rejects every domain type we
// actually want to read rows into.
export async function query<T extends object>(
  text: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  const result = await getPool().query(text, params as unknown[]);
  return result.rows as T[];
}

export async function queryOne<T extends object>(
  text: string,
  params: readonly unknown[] = [],
): Promise<T | null> {
  const rows = await query<T>(text, params);
  return rows[0] ?? null;
}

/**
 * Runs `fn` inside a transaction on a dedicated connection, committing on
 * success and rolling back on any throw.
 *
 * Everything that touches seat allocation goes through here. Note that no
 * external network call (i.e. the payment gateway) ever happens inside one of
 * these callbacks - holding a row lock across a third-party HTTP request is how
 * you turn a 50ms lock into a 30s outage.
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      /* connection is already broken; the pool will discard it */
    });
    throw error;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  const pool = globalThis.__ottodotPool;
  globalThis.__ottodotPool = undefined;
  await pool?.end();
}

/** Postgres error codes we translate into domain errors. */
export const PG_UNIQUE_VIOLATION = '23505';
export const PG_CHECK_VIOLATION = '23514';

export function isPgError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

export function pgConstraintName(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'constraint' in error) {
    const constraint = (error as { constraint?: unknown }).constraint;
    return typeof constraint === 'string' ? constraint : undefined;
  }
  return undefined;
}
