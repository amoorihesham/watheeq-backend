import { buildApp } from './app.ts';
import { nowFromEnv } from './platform/time/now.ts';

const now = nowFromEnv(process.env);
const app = buildApp({ now, logger: true });

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';

if (process.env.WATHEEQ_NOW) {
  app.log.warn({ pinnedNow: now().toISOString() }, 'clock pinned by WATHEEQ_NOW');
}

await app.listen({ port, host });
