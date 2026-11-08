import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Config } from '../config/config.ts';
import type { DB } from './schema.ts';

/** The typed database: the pool, or a transaction inside a command (codebase.md section 7). */
export type Db = Kysely<DB>;

/**
 * How column values are read, for this pool only (the global `pg.types` stays untouched).
 * A `date` column is a calendar date with no time zone, such as a holiday's `2026-02-22`.
 * node-pg's default turns it into a `Date` at midnight in the machine's zone, which is a
 * different instant on every server; kept as the `YYYY-MM-DD` text, it means the same everywhere.
 * `pnpm db:types` generates `date` as `string` to match (`dateParser` in .kysely-codegenrc.json).
 */
const types: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    oid === pg.types.builtins.DATE
      ? (value: string) => value
      : pg.types.getTypeParser(oid, format)) as pg.CustomTypesConfig['getTypeParser'],
};

/**
 * Builds Kysely over a connection pool. The pool connects on the first query, not here,
 * and `db.destroy()` closes it on shutdown.
 */
export function createDb(config: Pick<Config, 'DATABASE_URL'>): Db {
  return new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: config.DATABASE_URL, types }),
    }),
  });
}
