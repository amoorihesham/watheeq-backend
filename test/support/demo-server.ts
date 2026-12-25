import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { loadContract } from '../../src/platform/contract/contract.ts';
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
 * A browser on the frontend's page: its Origin on every call, and the session cookie it was given.
 * Every reply is checked against the contract operation the call names.
 * `path` is the contract's path; `/api` is added here.
 */
export function browser(base: string) {
  let cookie: string | undefined;
  async function call(operationId: string, path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set('origin', localEnv.APP_BASE_URL);
    if (cookie) headers.set('cookie', cookie);
    const res = await fetch(`${base}/api${path}`, {
      signal: AbortSignal.timeout(10_000),
      ...init,
      headers,
    });
    const session = res.headers
      .getSetCookie()
      .find((c) => c.startsWith('watheeq_session='))
      ?.split(';')[0];
    if (session) cookie = session;
    const body = await res.text();
    assertMatchesContract(operationId, {
      statusCode: res.status,
      headers: Object.fromEntries(res.headers),
      body,
    });
    return { status: res.status, json: () => JSON.parse(body) };
  }
  const json = (method: string, payload: object): RequestInit => ({
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { call, json };
}

/** The operator API's host name, as the operator web app's browser sends it. */
export const OPERATOR_HOST = 'ops.localhost';

/**
 * One HTTP call with a `Host` header of the caller's choosing, which `fetch` refuses to send.
 * Fails when the server does not answer in 10 s.
 */
export function requestOnHost(
  url: URL,
  host: string,
  init: { method?: string; headers?: Headers; body?: string },
): Promise<{ status: number; headers: Headers; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host };
    init.headers?.forEach((value, key) => {
      headers[key] = value;
    });
    const deadline = setTimeout(
      () => req.destroy(new Error(`no complete answer from ${url} in 30 s`)),
      30_000,
    );
    const req = httpRequest(
      url,
      { method: init.method ?? 'GET', headers, timeout: 10_000 },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('error', (error) => {
          clearTimeout(deadline);
          reject(error);
        });
        res.on('end', () => {
          clearTimeout(deadline);
          const replyHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            for (const one of [value ?? []].flat()) replyHeaders.append(key, one);
          }
          resolve({ status: res.statusCode ?? 0, headers: replyHeaders, text });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`no answer from ${url} in 10 s`)));
    req.on('error', (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    req.end(init.body);
  });
}

/**
 * A browser on the operator web app: the operator host name, the operator app's Origin, and the
 * operator session cookie it was given. Every reply is checked against `operator.yaml`.
 * The connection goes to the server's own address; only the `Host` header names the operator host.
 * `path` is the contract's path; `/op` is added here.
 */
export function operatorBrowser(base: string) {
  const contract = loadContract('operator');
  const port = new URL(base).port;
  let cookie: string | undefined;
  async function call(
    operationId: string,
    path: string,
    init: { method?: string; headers?: HeadersInit; body?: string } = {},
  ) {
    const headers = new Headers(init.headers);
    headers.set('origin', localEnv.OPERATOR_APP_BASE_URL);
    if (cookie) headers.set('cookie', cookie);
    const res = await requestOnHost(new URL(`${base}/op${path}`), `${OPERATOR_HOST}:${port}`, {
      ...init,
      headers,
    });
    const session = res.headers
      .getSetCookie()
      .find((c) => c.startsWith('watheeq_ops_session='))
      ?.split(';')[0];
    if (session) cookie = session;
    assertMatchesContract(
      operationId,
      { statusCode: res.status, headers: Object.fromEntries(res.headers), body: res.text },
      contract,
    );
    return { status: res.status, json: () => JSON.parse(res.text) };
  }
  const json = (method: string, payload: object) => ({
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { call, json };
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
