import { buildApp } from './app.ts';
import type { Deps } from './deps.ts';
import { loadConfig } from './platform/config/config.ts';
import { createDb } from './platform/db/db.ts';
import { createMail } from './platform/mail/mail.ts';
import { s3 } from './platform/storage/s3.ts';
import { clockFor } from './platform/time/now.ts';
import { createSweep } from './sweep/sweep.ts';

// The composition root: the one place that builds the real parts and hands them down.
const config = loadConfig();
const deps: Deps = {
  config,
  // `app` exists before any query can fail, so the pool logs through it.
  db: createDb(config, { error: (fields, message) => app.log.error(fields, message) }),
  mail: createMail(config),
  now: clockFor(config.WATHEEQ_NOW),
  storage: s3(config),
};

const app = buildApp(deps, { logger: true });
const sweep = createSweep(deps, { log: app.log });

if (config.WATHEEQ_NOW) {
  app.log.warn({ pinnedNow: deps.now().toISOString() }, 'clock pinned by WATHEEQ_NOW');
}

/**
 * The host sends SIGTERM before it stops the process (a deploy, a scale-down); Ctrl+C sends
 * SIGINT. The sweep stops first, so no new pass begins and the one running finishes; then
 * `app.close()` stops accepting connections first and lets in-flight requests finish,
 * then the remaining parts are released so the process exits on its own.
 */
async function shutdown(signal: NodeJS.Signals) {
  app.log.info({ signal }, 'shutting down');
  await sweep.stop();
  await app.close();
  await deps.db.destroy();
  deps.mail.close();
  deps.storage.client.destroy();
  deps.storage.signingClient.destroy();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ port: config.PORT, host: config.HOST });
if (config.SWEEP_ENABLED) sweep.start();
