import type { Deps } from '../../src/deps.ts';
import { loadConfig } from '../../src/platform/config/config.ts';
import { s3 } from '../../src/platform/storage/s3.ts';
import { fixedNow } from '../../src/platform/time/now.ts';

/** The local values of `.env.example`, fixed here so a test never depends on the machine's env. */
export const localEnv = {
  HOST: '127.0.0.1',
  PORT: '3000',
  DATABASE_URL: 'postgres://watheeq:watheeq@127.0.0.1:55432/watheeq',
  S3_ENDPOINT: 'http://127.0.0.1:58333',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'watheeq-attachments',
  S3_ACCESS_KEY_ID: 'watheeq-dev-access',
  S3_SECRET_ACCESS_KEY: 'watheeq-dev-secret-not-for-production',
} as const;

/** The phase 1 demo instant, Sunday 2026-11-08 10:00 Riyadh; tests never read the real clock. */
export const DEMO_INSTANT = new Date('2026-11-08T07:00:00Z');

/**
 * The test version of the composition root: the same parts `server.ts` builds, from fixed values,
 * with the clock pinned. A test replaces only the part it is about, as in `testDeps({ now })`.
 * When a part joins `Deps` (the database in T8), it is added here once, not in every test.
 */
export function testDeps(overrides: Partial<Deps> = {}): Deps {
  const config = loadConfig(localEnv);
  return { config, now: fixedNow(DEMO_INSTANT), storage: s3(config), ...overrides };
}
