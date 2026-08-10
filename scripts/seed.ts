/**
 * Loads db/seed.sql. The file truncates first, so this is safe to re-run
 * whenever you want a clean demo state.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import './load-env';
import { getPool, closePool, query } from '../src/lib/db';

async function main(): Promise<void> {
  const sql = readFileSync(resolve(process.cwd(), 'db/seed.sql'), 'utf8');
  await getPool().query(sql);

  const summary = await query<{
    title: string;
    capacity: number;
    confirmed: number;
    seats_remaining: number;
  }>(
    `SELECT c.title, c.capacity,
            count(b.id) FILTER (WHERE b.status = 'confirmed')::int AS confirmed,
            (c.capacity - count(b.id) FILTER (WHERE b.status = 'confirmed'))::int AS seats_remaining
       FROM trial_classes c
       LEFT JOIN bookings b ON b.trial_class_id = c.id
      GROUP BY c.id, c.title, c.capacity, c.starts_at
      ORDER BY c.starts_at`,
  );

  console.log('✓ seeded\n');
  console.table(summary);
  console.log('Edge cases in the seed:');
  console.log('  · Intro to Fractions       — wide open (4 seats)');
  console.log('  · Volcanoes & Earthquakes  — exactly 3 confirmed, 1 seat left (race target)');
  console.log('  · Speed Math Sprint        — full, every booking must be rejected');
  console.log('  · Simple Machines          — confirmed + declined payment + expired hold');

  await closePool();
}

main().catch((error: unknown) => {
  console.error('✗ seed failed');
  console.error(error);
  process.exit(1);
});
