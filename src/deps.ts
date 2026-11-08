import type { Config } from './platform/config/config.ts';
import type { Db } from './platform/db/db.ts';
import type { S3Settings } from './platform/storage/s3.ts';
import type { Now } from './platform/time/now.ts';

/**
 * The real parts every entry point is handed: built once in `server.ts` (the composition root),
 * in `test/support/deps.ts` for tests, and by each operator script for itself.
 * T10 adds `mail`.
 */
export type Deps = {
  config: Config;
  db: Db;
  now: Now;
  storage: S3Settings;
};
