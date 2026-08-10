/**
 * Runs before every test file. Loads .env so the suite talks to the same
 * Postgres the app does, and fails loudly if the database is not reachable -
 * a connection refused error buried in the first assertion is a bad first
 * experience for anyone running these.
 */
import '../scripts/load-env';
import { getPool } from '@/lib/db';

const pool = getPool();

try {
  const client = await pool.connect();
  client.release();
} catch (error) {
  throw new Error(
    'Could not connect to Postgres. Start it with `npm run db:up` and apply the ' +
      `schema with \`npm run db:reset\`.\n\nUnderlying error: ${String(error)}`,
  );
}
