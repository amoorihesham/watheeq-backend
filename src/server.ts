import { buildApp } from './app.ts';
import type { Deps } from './deps.ts';
import { loadConfig } from './platform/config/config.ts';
import { createDb } from './platform/db/db.ts';
import { s3 } from './platform/storage/s3.ts';
import { clockFor } from './platform/time/now.ts';

// The composition root: the one place that builds the real parts and hands them down.
const config = loadConfig();
const deps: Deps = {
  config,
  db: createDb(config),
  now: clockFor(config.WATHEEQ_NOW),
  storage: s3(config),
};

const app = buildApp(deps, { logger: true });

if (config.WATHEEQ_NOW) {
  app.log.warn({ pinnedNow: deps.now().toISOString() }, 'clock pinned by WATHEEQ_NOW');
}

/**
 * The host sends SIGTERM before it stops the process (a deploy, a scale-down); Ctrl+C sends
 * SIGINT. `app.close()` stops accepting connections first and lets in-flight requests finish,
 * then the remaining parts are released so the process exits on its own.
 */
async function shutdown(signal: NodeJS.Signals) {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await deps.db.destroy();
  deps.storage.client.destroy();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ port: config.PORT, host: config.HOST });
