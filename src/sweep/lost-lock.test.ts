import { randomBytes, randomUUID } from 'node:crypto';
import type { S3Client } from '@aws-sdk/client-s3';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../test/support/lock-waiters.ts';
import { submitRequest } from '../../test/support/requests.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { insertAttachment } from '../attachments/queries.ts';
import type { Deps } from '../deps.ts';
import { queueContactEmail } from '../notifications/commands/queue-contact-email.ts';
import { queueEmail } from '../notifications/commands/queue-email.ts';
import { findTenantRowForUpdate, insertExportDiscard } from '../organization/queries.ts';
import { createDb, type Db } from '../platform/db/db.ts';
import { createMail, type Mail } from '../platform/mail/mail.ts';
import { randomKey } from '../platform/storage/upload.ts';
import { fixedNow } from '../platform/time/now.ts';
import { lockRequestForEscalation } from '../requests/queries.ts';
import { createSweep, SWEEP_LOCK_KEY } from './sweep.ts';

/**
 * A pass whose lock connection drops during the first item of a loop leaves the second one, and the
 * next pass does it. Each case fails without `whileHeld` at its own caller in `sweep.ts`.
 */
const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
/** The sweep's own database, whose pool says when it has heard of the drop. */
let swept: Db;
let dropReported: () => void = () => {};
const warned: string[] = [];
const logged: object[] = [];
const escalationRuns: object[] = [];
const collect = (fields: object, message: string) => {
  if (message === 'sweep: escalations') escalationRuns.push(fields);
};
const log = {
  info: collect,
  warn: (fields: object, message: string) => {
    collect(fields, message);
    warned.push(message);
  },
  error: (fields: object) => logged.push(fields),
};

/** A contact email is sent only while its end date is still the tenant's; this one is never due. */
const FAR_END = '2099-01-01';

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `lost-${randomUUID()}.sa` });
  swept = createDb({ DATABASE_URL: t.url }, { error: () => dropReported() });
});

afterAll(() => swept?.destroy());

beforeEach(async () => {
  warned.length = 0;
  logged.length = 0;
  escalationRuns.length = 0;
  await t.deps.db.deleteFrom('outbox_emails').execute();
  await t.deps.db.deleteFrom('operator_outbox_emails').execute();
  await t.deps.db.deleteFrom('contact_outbox_emails').execute();
});

/** Ends the backend that holds the sweep's lock, and returns once the sweep's pool has heard. */
async function dropLockConnection() {
  const reported = new Promise<void>((resolve) => {
    dropReported = resolve;
  });
  const { rows } = await sql<{ ended: boolean }>`
    SELECT pg_terminate_backend(l.pid, 2000) AS ended FROM pg_locks l
     WHERE l.locktype = 'advisory' AND l.granted AND l.objid = ${SWEEP_LOCK_KEY}
       AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
  `.execute(t.deps.db);
  expect(rows).toEqual([{ ended: true }]);
  await reported;
}

type Case = {
  overrides?: Partial<Deps>;
  /** Runs beside the first pass, for a drop made while an item waits on a held row lock. */
  during?: () => Promise<void>;
  /** Whether the first and the second item are done. */
  done: () => Promise<boolean[]>;
  /** What else must hold after the first pass, and after the second. */
  stopped?: () => unknown;
  finished?: () => unknown;
};

/** A mail server that drops the lock while it takes the first email. */
function droppingMail() {
  const real = createMail(t.deps.config);
  let sends = 0;
  const mail: Mail = {
    close: () => real.close(),
    send: async (message) => {
      sends += 1;
      if (sends === 1) await dropLockConnection();
      return real.send(message);
    },
  };
  return { mail, sends: () => sends };
}

/** Holds a row the first item needs, and drops the lock once that item waits for it. */
async function droppingWhileBlocked(lock: (tx: Db) => Promise<unknown>) {
  const holder = await heldOpen(t.deps.db, lock);
  return async () => {
    try {
      await waitForLockWaiters(t.deps.db, 1);
      await dropLockConnection();
    } finally {
      holder.release();
      await holder.done;
    }
  };
}

const sentOf = async (
  table: 'outbox_emails' | 'operator_outbox_emails' | 'contact_outbox_emails',
) =>
  (await t.deps.db.selectFrom(table).select('status').orderBy('id').execute()).map(
    (row) => row.status === 'sent',
  );

async function tenantEmails(): Promise<Case> {
  for (const n of [1, 2]) {
    await t.deps.db.transaction().execute((tx) =>
      queueEmail(
        { db: tx, now: t.deps.now },
        {
          tenantId: tenant.tenantId,
          userId: tenant.gc.id,
          template: 'verify_email',
          linkPath: `/verify-email?token=lost-${n}`,
        },
      ),
    );
  }
  // Work of the last step, so a pass that only left the email loop early would still do it.
  const failure = await t.deps.db
    .insertInto('login_failures')
    .values({
      email: 'lost@x.sa',
      ip: '10.9.9.8',
      failed_at: new Date(DEMO_INSTANT.getTime() - 16 * 60_000),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const oldFailures = () =>
    t.deps.db.selectFrom('login_failures').select('id').where('id', '=', failure.id).execute();
  const { mail, sends } = droppingMail();
  return {
    overrides: { mail },
    done: () => sentOf('outbox_emails'),
    stopped: async () => expect(await oldFailures()).toHaveLength(1),
    finished: async () => {
      expect(sends()).toBe(2);
      expect(await oldFailures()).toHaveLength(0);
    },
  };
}

async function operatorEmails(): Promise<Case> {
  for (const n of [1, 2]) {
    const operator = await t.deps.db
      .insertInto('operators')
      .values({
        email: `lost-${randomUUID()}@watheeq.test`,
        name: 'Operator',
        role: 'support',
        status: 'invited',
        created_at: DEMO_INSTANT,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await t.deps.db
      .insertInto('operator_outbox_emails')
      .values({
        operator_id: operator.id,
        template: 'operator_invited',
        link_path: `/enrol?token=lost-${n}`,
        next_attempt_at: DEMO_INSTANT,
        created_at: DEMO_INSTANT,
      })
      .execute();
  }
  return {
    overrides: { mail: droppingMail().mail },
    done: () => sentOf('operator_outbox_emails'),
  };
}

async function contactEmails(): Promise<Case> {
  const ended = await makeTenant(t.deps, { domain: `lost-contact-${randomUUID()}.sa` });
  await t.ownerDb
    .updateTable('tenants')
    .set({ ends_on: FAR_END })
    .where('id', '=', ended.tenantId)
    .execute();
  for (const n of [1, 2]) {
    await t.deps.db.transaction().execute((tx) =>
      queueContactEmail(
        { db: tx, now: t.deps.now },
        {
          tenantId: ended.tenantId,
          recipientEmail: `lost-${n}-${randomUUID()}@customer.example`,
          locale: 'en',
          template: 'tenant_export_ready',
          endsOn: FAR_END,
        },
      ),
    );
  }
  return {
    overrides: { mail: droppingMail().mail },
    done: () => sentOf('contact_outbox_emails'),
  };
}

async function unfinishedDeletionRuns(): Promise<Case> {
  const ids: string[] = [];
  // Listed by start, so the first is the first closed.
  for (const hoursAgo of [2, 1]) {
    const own = await makeTenant(t.deps, { domain: `lost-run-${randomUUID()}.sa` });
    await t.deps.db
      .insertInto('tenant_deletion_runs')
      .values({
        tenant_id: own.tenantId,
        started_at: new Date(DEMO_INSTANT.getTime() - hoursAgo * 3_600_000),
      })
      .execute();
    ids.push(own.tenantId);
  }
  return {
    during: await droppingWhileBlocked((tx) => findTenantRowForUpdate(tx, ids[0] as string)),
    done: () =>
      Promise.all(
        ids.map(async (id) => {
          const run = await t.deps.db
            .selectFrom('tenant_deletion_runs')
            .select('finished_at')
            .where('tenant_id', '=', id)
            .executeTakeFirstOrThrow();
          return run.finished_at !== null;
        }),
      ),
  };
}

async function escalationCandidates(): Promise<Case> {
  const own = await makeTenant(t.deps, { domain: `lost-esc-${randomUUID()}.sa` });
  // Listed by ID, which grows with submission.
  const first = await submitRequest(t.deps, own, 'Noura');
  const second = await submitRequest(t.deps, own, 'Sara');
  return {
    // Three days after submission: past the notice deadline.
    overrides: { now: fixedNow(new Date(DEMO_INSTANT.getTime() + 3 * 24 * 3_600_000)) },
    during: await droppingWhileBlocked((tx) =>
      lockRequestForEscalation(tx, own.tenantId, first.id),
    ),
    done: () =>
      Promise.all(
        [first, second].map(async ({ id }) => {
          const fired = await t.deps.db
            .selectFrom('escalations')
            .select('level')
            .where('tenant_id', '=', own.tenantId)
            .where('request_id', '=', id)
            .execute();
          return fired.length > 0;
        }),
      ),
    // The log of a pass that ended early must not read as a full one.
    stopped: () =>
      expect(escalationRuns).toEqual([expect.objectContaining({ requests: 2, checked: 1 })]),
    finished: () =>
      expect(escalationRuns.at(-1)).toEqual(expect.objectContaining({ requests: 2, checked: 2 })),
  };
}

async function purges(): Promise<Case> {
  const long = new Date(DEMO_INSTANT.getTime() - 13 * 3_600_000);
  const session = await t.deps.db
    .insertInto('sessions')
    .values({
      id_hash: randomBytes(32),
      tenant_id: tenant.tenantId,
      user_id: tenant.gc.id,
      created_at: long,
      last_seen_at: long,
    })
    .returning('id_hash')
    .executeTakeFirstOrThrow();
  const failure = await t.deps.db
    .insertInto('login_failures')
    .values({ email: 'purge@x.sa', ip: '10.9.9.7', failed_at: long })
    .returning('id')
    .executeTakeFirstOrThrow();
  return {
    // The session purge skips a locked row, so the table is locked against its delete instead.
    during: await droppingWhileBlocked((tx) => sql`LOCK TABLE sessions IN SHARE MODE`.execute(tx)),
    done: async () => {
      const left = await Promise.all([
        t.deps.db
          .selectFrom('sessions')
          .select('id_hash')
          .where('id_hash', '=', session.id_hash)
          .execute(),
        t.deps.db.selectFrom('login_failures').select('id').where('id', '=', failure.id).execute(),
      ]);
      return left.map((rows) => rows.length === 0);
    },
  };
}

async function staleUploads(): Promise<Case> {
  const ids: string[] = [];
  // Listed by upload time, oldest first.
  for (const hoursAgo of [26, 25]) {
    const stale = await insertAttachment(t.deps.db, {
      tenantId: tenant.tenantId,
      uploadedBy: tenant.gc.id,
      filename: 'a.pdf',
      contentType: 'application/pdf',
      sizeBytes: 8,
      storageKey: randomKey(`attachments/${tenant.tenantId}`),
      uploadedAt: new Date(DEMO_INSTANT.getTime() - hoursAgo * 3_600_000),
    });
    ids.push(stale.id);
  }
  let deletes = 0;
  const client = {
    send: async (command: Parameters<S3Client['send']>[0]) => {
      deletes += 1;
      if (deletes === 1) await dropLockConnection();
      return t.deps.storage.client.send(command);
    },
  } as S3Client;
  return {
    overrides: { storage: { ...t.deps.storage, client } },
    done: () =>
      Promise.all(
        ids.map(async (id) => {
          const left = await t.deps.db
            .selectFrom('attachments')
            .select('id')
            .where('id', '=', id)
            .execute();
          return left.length === 0;
        }),
      ),
  };
}

async function discardedExports(): Promise<Case> {
  const keys: string[] = [];
  // Listed by the time of the discard, oldest first.
  for (const hoursAgo of [2, 1]) {
    const key = randomKey(`exports/${tenant.tenantId}`);
    const at = new Date(DEMO_INSTANT.getTime() - hoursAgo * 3_600_000);
    await insertExportDiscard(t.deps.db, tenant.tenantId, key, at);
    keys.push(key);
  }
  let deletes = 0;
  const client = {
    send: async (command: Parameters<S3Client['send']>[0]) => {
      deletes += 1;
      if (deletes === 1) await dropLockConnection();
      return t.deps.storage.client.send(command);
    },
  } as S3Client;
  return {
    overrides: { storage: { ...t.deps.storage, client } },
    done: () =>
      Promise.all(
        keys.map(async (key) => {
          const left = await t.deps.db
            .selectFrom('tenant_export_discards')
            .select('id')
            .where('storage_key', '=', key)
            .execute();
          return left.length === 0;
        }),
      ),
  };
}

describe('a pass that loses its lock', () => {
  it.each([
    ['tenant emails', tenantEmails],
    ['operator emails', operatorEmails],
    ['contact emails', contactEmails],
    ['unfinished deletion runs', unfinishedDeletionRuns],
    ['escalation candidates', escalationCandidates],
    ['purges', purges],
    ['stale uploads', staleUploads],
    ['discarded exports', discardedExports],
  ])('finishes the item in progress and leaves the rest: %s', async (_loop, arrange) => {
    const { overrides, during, done, stopped, finished } = await arrange();
    // A pinned duration keeps the escalation log an info line, however long the row was held.
    const sweep = createSweep(
      { ...t.deps, db: swept, ...overrides },
      { log, elapsedClock: () => 0 },
    );

    const [ran] = await Promise.all([sweep.tick(), during?.()]);

    expect(ran).toEqual({ ran: true });
    expect(await done()).toEqual([true, false]);
    await stopped?.();
    expect(warned.filter((message) => message.includes('lost its lock'))).toEqual([
      'sweep: the pass lost its lock and stopped; the next pass does the rest',
    ]);
    expect(logged).toEqual([]);

    // The next pass, with the row free and the connection sound.
    expect(await sweep.tick()).toEqual({ ran: true });

    expect(await done()).toEqual([true, true]);
    await finished?.();
  });
});
