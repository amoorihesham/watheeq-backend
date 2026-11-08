import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Config } from '../config/config.ts';
import { serializeError } from '../http/logging.ts';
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

/** The part of a Fastify or pino logger the pool uses. */
export type PoolLog = { error(fields: object, message: string): void };

const stderrLog: PoolLog = {
  error: (fields, message) =>
    process.stderr.write(`${JSON.stringify({ ...fields, msg: message })}\n`),
};

/**
 * The connection pool. An idle connection can die (a database restart, a network drop); the pool
 * then emits `error`, and an emitter with no listener turns that into a crash of the whole process.
 * The pool drops the dead connection itself and connects again on the next query, so the listener
 * only logs: error name and code, never the message or a Postgres `detail` (row values).
 */
export function createPool(
  config: Pick<Config, 'DATABASE_URL'>,
  log: PoolLog = stderrLog,
): pg.Pool {
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, types });
  pool.on('error', (error) => {
    log.error({ err: serializeError(error) }, 'database pool: an idle connection failed');
  });
  return pool;
}

/**
 * Builds Kysely over a connection pool. The pool connects on the first query, not here,
 * and `db.destroy()` closes it on shutdown. `log` receives pool errors; `server.ts` passes the app's.
 */
export function createDb(config: Pick<Config, 'DATABASE_URL'>, log?: PoolLog): Db {
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool: createPool(config, log) }) });
}
