/**
 * Runs the invariant sweep against whatever is currently in the database.
 * Exits non-zero on any violation, so it works as a CI gate or a cron alert.
 *
 *   npm run check:invariants
 */
import './load-env';
import { closePool } from '../src/lib/db';
import { checkInvariants, INVARIANT_NAMES } from '../src/server/invariants';

async function main(): Promise<void> {
  const report = await checkInvariants();

  const failed = new Set(report.violations.map((violation) => violation.invariant));
  for (const name of INVARIANT_NAMES) {
    console.log(`${failed.has(name) ? '✗' : '✓'} ${name}`);
  }

  if (!report.ok) {
    console.log('\nViolations:');
    console.dir(report.violations, { depth: 6 });
  }

  await closePool();
  process.exit(report.ok ? 0 : 1);
}

main().catch(async (error: unknown) => {
  console.error(error);
  await closePool();
  process.exit(1);
});
