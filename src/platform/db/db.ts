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

/** The open connections of every `createPool` pool, by the pid of their Postgres backend. */
const openBackends = new Map<number, pg.PoolClient>();

/**
 * For work that needs one session to live on, such as an advisory lock: says, with no query,
 * whether the connection to backend `pid` has not yet reported an error or its end.
 * Throws for a backend that no `createPool` pool holds, rather than calling it lost.
 */
export function watchBackend(pid: number): () => boolean {
  const client = openBackends.get(pid);
  if (!client) throw new Error(`Backend ${pid} is not a connection of a createPool pool`);
  return () => openBackends.get(pid) === client;
}

/**
 * The connection pool. A connection can die at any time (a database restart, a network drop) and
 * then emits `error`, and an emitter with no listener turns that into a crash of the whole process.
 * The pool listens only while a connection is idle in it, so each connection gets a listener of its
 * own for the time it is checked out, such as the sweep's lock connection for a whole pass.
 * The pool drops the dead connection itself and connects again on the next query, and whoever holds
 * it fails on their next query, so the listeners only log, once per connection: the error's name,
 * code and stack (whose first line holds the message), never a Postgres `detail` (row values).
 */
export function createPool(
  config: Pick<Config, 'DATABASE_URL'>,
  log: PoolLog = stderrLog,
): pg.Pool {
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, types });
  // A dying connection emits twice (the server's reason, then the closed socket), and an idle one
  // reaches both listeners; the first error is the one that says why.
  const reported = new WeakSet<pg.PoolClient>();
  function report(error: Error, client?: pg.PoolClient) {
    if (client) {
      if (reported.has(client)) return;
      reported.add(client);
    }
    log.error({ err: serializeError(error) }, 'database pool: a connection failed');
  }
  pool.on('error', report);
  pool.on('connect', (client) => {
    // pg sets `processID` on every connection, but its types leave it out.
    const { processID } = client as pg.PoolClient & { processID: number };
    openBackends.set(processID, client);
    function closed() {
      if (openBackends.get(processID) === client) openBackends.delete(processID);
    }
    client.on('error', (error) => {
      closed();
      report(error, client);
    });
    client.on('end', closed);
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
