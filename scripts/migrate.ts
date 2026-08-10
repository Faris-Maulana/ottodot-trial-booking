/**
 * Minimal forward-only migration runner.
 *
 * Deliberately not a migration framework - there is one migration and the point
 * of this exercise is the booking logic, not the tooling. It does the two things
 * that actually matter: apply each file exactly once, and do it transactionally.
 *
 *   tsx scripts/migrate.ts            apply pending migrations
 *   tsx scripts/migrate.ts --fresh    drop everything first (used by db:reset)
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import './load-env';
import { getPool, closePool } from '../src/lib/db';

const MIGRATIONS_DIR = resolve(process.cwd(), 'db/migrations');

async function main(): Promise<void> {
  const fresh = process.argv.includes('--fresh');
  const client = await getPool().connect();

  try {
    if (fresh) {
      console.log('· dropping schema public');
      await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const { rows } = await client.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations',
    );
    const applied = new Set(rows.map((row) => row.filename));

    const files = readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith('.sql'))
      .sort();

    let ran = 0;
    for (const filename of files) {
      if (applied.has(filename)) {
        console.log(`· ${filename} (already applied)`);
        continue;
      }

      const sql = readFileSync(resolve(MIGRATIONS_DIR, filename), 'utf8');
      console.log(`↑ ${filename}`);

      // Each migration file manages its own BEGIN/COMMIT.
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
      ran += 1;
    }

    console.log(ran === 0 ? '✓ schema already up to date' : `✓ applied ${ran} migration(s)`);
  } finally {
    client.release();
    await closePool();
  }
}

main().catch((error: unknown) => {
  console.error('✗ migration failed');
  console.error(error);
  process.exit(1);
});
