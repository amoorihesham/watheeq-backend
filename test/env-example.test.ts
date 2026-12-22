import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * `.env.example` is copied to `.env` locally and by CI, so its two database URLs must name two
 * different logins: the app's member and the owner who migrates (ADR 0016).
 */

const lines = readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split('\n');

function userOf(variable: string): string {
  const line = lines.find((candidate) => candidate.startsWith(`${variable}=`));
  expect(line, `${variable} is set in .env.example`).toBeDefined();
  return decodeURIComponent(new URL(line?.slice(variable.length + 1) ?? '').username);
}

describe('.env.example database logins', () => {
  it('connects the app as the member and migrates as a different user', () => {
    expect(userOf('DATABASE_URL')).toBe('watheeq_member');
    expect(userOf('MIGRATION_DATABASE_URL')).not.toBe(userOf('DATABASE_URL'));
  });
});
