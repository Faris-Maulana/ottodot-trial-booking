/**
 * Configuration, read lazily from the environment.
 *
 * Deliberately contains no filesystem access. Next.js loads `.env` / `.env.local`
 * itself, and reading files from here would make Turbopack trace the entire
 * project into the server bundle. The standalone scripts and Vitest get the same
 * values via `scripts/load-env.ts`, which runs before anything imports this.
 *
 * The defaults match docker-compose.yml, so a fresh clone runs with no .env file.
 */

export const DEFAULT_DATABASE_URL = 'postgres://ottodot:ottodot@localhost:55434/ottodot_trial';

export function databaseUrl(): string {
  return process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

export function bookingHoldMinutes(): number {
  const parsed = Number(process.env.BOOKING_HOLD_MINUTES ?? 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10;
}
