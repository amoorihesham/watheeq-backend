import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { memberUrl } from './support/database.ts';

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

  it('gives memberUrl the login of DATABASE_URL on the url it is given', () => {
    vi.stubEnv('DATABASE_URL', 'postgres://some_member:s3cret@db.example:1/app');
    try {
      expect(memberUrl('postgres://owner:pw@127.0.0.1:55433/other')).toBe(
        'postgres://some_member:s3cret@127.0.0.1:55433/other',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('fails clearly when DATABASE_URL is missing', () => {
    vi.stubEnv('DATABASE_URL', '');
    try {
      expect(() => memberUrl('postgres://owner:pw@127.0.0.1:55433/other')).toThrow(
        /DATABASE_URL is not set/,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
