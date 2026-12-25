import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { type Contract, loadContract } from '../../src/platform/contract/contract.ts';
import { assertMatchesContract } from './contract-response.ts';
import { localEnv } from './deps.ts';

/**
 * A phase demo run as the owner would run it: `pnpm seed:demo`, then `pnpm start` with the clock
 * pinned, both as real processes on the calling file's own database, and every step over HTTP
 * with nothing but `fetch`.
 */
/**
 * Per-test timeout of the phase demos, instead of vitest's 5 s. A demo is a whole user journey
 * at production cost: every sign-up, email verification, and login runs scrypt at N = 2^17
 * (about 230 ms here, more in CI and when files run side by side), and email steps wait for the
 * sweep. A journey has a fixed number of those steps, so it is slow but bounded.
 */
export const DEMO_TEST_TIMEOUT = 30_000;

export type DemoServer = { base: string; log: () => string; stop: () => Promise<void> };

/** How long the server may take to listen; under the callers' 30 s `beforeAll` limit, so this fails first. */
const READY_TIMEOUT_MS = 20_000;

/** A port nobody is listening on right now, so parallel test files never collide. */
async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  probe.close();
  if (typeof address !== 'object' || address === null) throw new Error('No port');
  return address.port;
}

/**
 * Seeds Acme into `databaseUrl` (unless `seed: false`) and starts the server on it with the clock pinned at `pinned`.
 * `sweep: false` starts it without the sweep, for a demo that runs the sweep's pass itself and
 * must not compete with the server's for the pass lock.
 * `seed: false` skips the Acme seed, for a demo that builds its own tenant from nothing and
 * must not find `acme.sa` already taken by the seed's tenant.
 */
export async function startDemoServer(
  databaseUrl: string,
  pinned: string,
  { sweep = true, seed = true }: { sweep?: boolean; seed?: boolean } = {},
): Promise<DemoServer> {
  // The env a developer's `.env` would hold, on this file's database, with the clock pinned.
  const env = {
    PATH: process.env.PATH,
    ...localEnv,
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    SWEEP_ENABLED: String(sweep),
    WATHEEQ_NOW: pinned,
  };

  if (seed)
    await promisify(execFile)(process.execPath, ['src/scripts/seed-demo.ts'], {
      env: { ...env, PORT: String(await freePort()) },
      timeout: 20_000,
    });

  // A free port is chosen and then the server is spawned, so two files starting together can pick
  // the same one; the loser exits with EADDRINUSE and gets a new port. Any other failure is final.
  for (let attempt = 1; ; attempt++) {
    try {
      return await spawnServer({ ...env, PORT: String(await freePort()) });
    } catch (error) {
      if (attempt >= PORT_ATTEMPTS || !String(error).includes('EADDRINUSE')) throw error;
    }
  }
}

const PORT_ATTEMPTS = 3;

async function spawnServer(env: NodeJS.ProcessEnv): Promise<DemoServer> {
  let log = '';
  const server: ChildProcess = spawn(process.execPath, ['src/server.ts'], { env });
  server.stdout?.on('data', (chunk) => {
    log += chunk;
  });
  server.stderr?.on('data', (chunk) => {
    log += chunk;
  });
  // SIGTERM runs the server's own shutdown, so its pool is closed before the database is dropped.
  // A server that already exited, by itself or by a signal, has nothing left to stop.
  async function stop() {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill('SIGTERM');
      await once(server, 'exit');
    }
  }

  // Ready once Fastify logs that it listens; an early exit fails the file with the server's own
  // words. A server that never gets there is stopped here, because the caller only gets a handle
  // to stop once this returns.
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.stdout?.on('data', () => {
        if (log.includes('Server listening')) resolve();
      });
      server.once('exit', (code) => reject(new Error(`server exited (${code}):\n${log}`)));
      timer = setTimeout(
        () => reject(new Error(`server not listening after ${READY_TIMEOUT_MS} ms:\n${log}`)),
        READY_TIMEOUT_MS,
      );
    });
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }

  return { base: `http://localhost:${env.PORT}`, log: () => log, stop };
}

/**
 * A browser on the web app's page: its Origin on every call, and the session cookie it was given.
 * Every reply is checked against the contract operation the call names.
 */
function sideBrowser(base: string, prefix: string, cookieName: string, contract?: Contract) {
  let cookie: string | undefined;
  async function call(operationId: string, path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set('origin', localEnv.APP_BASE_URL);
    if (cookie) headers.set('cookie', cookie);
    const res = await fetch(`${base}${prefix}${path}`, {
      signal: AbortSignal.timeout(10_000),
      ...init,
      headers,
    });
    const session = res.headers
      .getSetCookie()
      .find((c) => c.startsWith(`${cookieName}=`))
      ?.split(';')[0];
    if (session) cookie = session;
    const body = await res.text();
    assertMatchesContract(
      operationId,
      { statusCode: res.status, headers: Object.fromEntries(res.headers), body },
      contract,
    );
    return { status: res.status, json: () => JSON.parse(body) };
  }
  const json = (method: string, payload: object): RequestInit => ({
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  /** The session cookie as `name=value`, for a demo that sends it somewhere it does not belong. */
  const sessionCookie = () => cookie ?? '';
  return { call, json, sessionCookie };
}

/** A tenant user's browser. `path` is the contract's path; `/api` is added here. */
export function browser(base: string) {
  return sideBrowser(base, '/api', 'watheeq_session');
}

/** An operator's browser, checked against `operator.yaml`; `/op` is added to the contract's path. */
export function operatorBrowser(base: string) {
  return sideBrowser(base, '/op', 'watheeq_ops_session', loadContract('operator'));
}

/**
 * Runs a `src/scripts/` script as `pnpm` would, on `databaseUrl` with the clock pinned, and
 * returns what it printed; a script that exits non-zero rejects with its own words.
 */
export async function runScript(
  databaseUrl: string,
  pinned: string,
  script: string,
  args: string[],
): Promise<string> {
  const env = {
    PATH: process.env.PATH,
    ...localEnv,
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    WATHEEQ_NOW: pinned,
  };
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [`src/scripts/${script}.ts`, ...args],
    { env, timeout: 20_000 },
  );
  return stdout;
}
