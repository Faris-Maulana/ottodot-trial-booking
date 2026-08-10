/**
 * Reads .env.local / .env into process.env for the standalone scripts and for
 * Vitest. Next.js does this itself, which is why this lives outside src/ - see
 * the note in src/lib/env.ts.
 *
 * Import this before anything that reads configuration:
 *
 *     import './load-env';
 *     import { getPool } from '../src/lib/db';
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function loadEnvFile(fileName: string): void {
  let contents: string;
  try {
    contents = readFileSync(resolve(process.cwd(), fileName), 'utf8');
  } catch {
    return; // Absent file is fine; src/lib/env.ts has working defaults.
  }

  for (const rawLine of contents.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const separatorIndex = line.indexOf('=');
    if (separatorIndex === -1) continue;

    const key = line.slice(0, separatorIndex).trim();
    // A real environment variable always wins over the file.
    if (process.env[key] !== undefined) continue;

    process.env[key] = line
      .slice(separatorIndex + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
  }
}

loadEnvFile('.env.local');
loadEnvFile('.env');
