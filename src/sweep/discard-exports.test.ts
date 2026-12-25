import { randomUUID } from 'node:crypto';
import type { S3Client } from '@aws-sdk/client-s3';
import { DeleteObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it } from 'vitest';
import { useLiveDay, useTestDeps } from '../../test/support/deps.ts';
import { addActiveOperator, clearOperators } from '../../test/support/operators.ts';
import { makeBareTenant, makeTenant } from '../../test/support/tenant.ts';
import {
  addCustomerContact,
  deletionDay,
  endDateOnDay,
  markDeleted,
  openSuspensionRow,
  setEndsOn,
} from '../../test/support/tenant-lifecycle.ts';
import type { Deps } from '../deps.ts';
import { queueEmail } from '../notifications/commands/queue-email.ts';
import { buildTenantExport } from '../organization/commands/build-tenant-export.ts';
import { cancelTenantEnd } from '../organization/commands/cancel-tenant-end.ts';
import { setTenantEndDate } from '../organization/commands/set-tenant-end-date.ts';
import { insertExportDiscard } from '../organization/queries.ts';
import { s3 } from '../platform/storage/s3.ts';
import { createSweep } from './sweep.ts';

/** The sweep removes the export files that a cancel or a build left to remove (ADR 0017). */
const day = useLiveDay(() => t.deps.db);
const t = useTestDeps({ now: () => day.instant });

const failed: string[] = [];
const log = {
  info: () => {},
  warn: () => {},
  error: (_fields: object, message: string) => void failed.push(message),
};
const failures = () => failed.filter((message) => message.includes('discarded export'));
const tick = (overrides: Partial<Deps> = {}) =>
  createSweep({ ...t.deps, ...overrides }, { log }).tick();

beforeEach(async () => {
  failed.length = 0;
  await clearOperators(t.ownerUrl);
  await t.deps.db.deleteFrom('tenant_export_discards').execute();
});

const store = (key: string) =>
  t.deps.storage.client.send(
    new PutObjectCommand({ Bucket: t.deps.storage.bucket, Key: key, Body: 'zip' }),
  );

const objectsOf = async (tenantId: string) =>
  (
    await t.deps.storage.client.send(
      new ListObjectsV2Command({ Bucket: t.deps.storage.bucket, Prefix: `exports/${tenantId}/` }),
    )
  ).Contents?.map((object) => object.Key) ?? [];

const discards = async () =>
  (
    await t.deps.db
      .selectFrom('tenant_export_discards')
      .select('storage_key')
      .orderBy('created_at')
      .execute()
  ).map((row) => row.storage_key);

/** A stored file and its discard, `minutesAgo` old. */
async function discarded(tenantId: string, minutesAgo = 1) {
  const key = `exports/${tenantId}/${day.date}/${randomUUID()}/export.zip`;
  await store(key);
  const at = new Date(day.instant.getTime() - minutesAgo * 60_000);
  await insertExportDiscard(t.deps.db, tenantId, key, at);
  return key;
}

/** The real store, except that each delete `fails` picks is thrown instead; counts the deletes. */
function storeThat(fails: (key: string) => Error | null) {
  const deleted: string[] = [];
  const client = {
    send: async (command: Parameters<S3Client['send']>[0]) => {
      if (command instanceof DeleteObjectCommand) {
        const key = command.input.Key as string;
        deleted.push(key);
        const error = fails(key);
        if (error) throw error;
      }
      return t.deps.storage.client.send(command);
    },
  } as S3Client;
  return { storage: { ...t.deps.storage, client }, deleted };
}

describe('the sweep removes discarded exports', () => {
  it('deletes a left discard and its object, of an open, a suspended, and a deleted tenant', async () => {
    const tenants = [];
    for (let n = 0; n < 3; n += 1) tenants.push((await makeBareTenant(t.deps)).tenantId);
    const [open, suspended, deleted] = tenants as [string, string, string];
    await openSuspensionRow(t.deps.db, suspended, day.instant);
    // A deleted tenant has an end date; only the owner connection may write one that is past.
    await setEndsOn(t.ownerDb, deleted, endDateOnDay(day.date, deletionDay + 1));
    await markDeleted(t.deps.db, deleted, day.instant);
    for (const tenantId of tenants) await discarded(tenantId);

    await tick();

    expect(await discards()).toEqual([]);
    for (const tenantId of [open, suspended, deleted]) {
      expect(await objectsOf(tenantId)).toEqual([]);
    }
    expect(failures()).toEqual([]);
  });

  it('keeps the new export of the same date set again while the old discard is deleted', async () => {
    const operator = await addActiveOperator(t.deps, { at: day.instant, role: 'owner' });
    const actor = { operatorId: operator.operatorId, role: 'owner' as const };
    const { tenantId } = await makeBareTenant(t.deps);
    await addCustomerContact(t.deps.db, tenantId, day.instant);
    const endAndBuild = async () => {
      await setTenantEndDate(t.deps, actor, tenantId, { endsOn: day.date });
      await buildTenantExport(t.deps, { tenantId, endsOn: day.date });
    };
    await endAndBuild();
    const { storage } = storeThat(() => new Error('the store is away'));
    await cancelTenantEnd({ ...t.deps, storage }, actor, tenantId, log);
    const [old] = await discards();
    await endAndBuild();
    const current = (
      await t.deps.db
        .selectFrom('tenant_exports')
        .select('storage_key')
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow()
    ).storage_key;
    expect((await objectsOf(tenantId)).sort()).toEqual([old, current].sort());

    await tick();

    expect(await objectsOf(tenantId)).toEqual([current]);
    expect(await discards()).toEqual([]);
  });

  // Guard: a discard is deleted by its own id (deleteExportDiscard, organization/queries.ts).
  it('keeps the discard of a build that finishes between a cancel deleting the object and the row', async () => {
    const operator = await addActiveOperator(t.deps, { at: day.instant, role: 'owner' });
    const actor = { operatorId: operator.operatorId, role: 'owner' as const };
    const { tenantId } = await makeBareTenant(t.deps);
    await addCustomerContact(t.deps.db, tenantId, day.instant);
    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: day.date });

    const objectDeleted = Promise.withResolvers<void>();
    const buildDone = Promise.withResolvers<void>();
    const real = t.deps.storage.client;
    const heldCancel = {
      ...t.deps.storage,
      client: {
        send: async (command: Parameters<S3Client['send']>[0]) => {
          const result = await real.send(command);
          if (command instanceof DeleteObjectCommand) {
            objectDeleted.resolve();
            await buildDone.promise;
          }
          return result;
        },
      } as S3Client,
    };
    let built = '';
    let cancel: Promise<void> | undefined;
    // The upload reaches the store only after the cancel has deleted its key.
    const lateUpload = {
      ...t.deps.storage,
      client: {
        send: async (command: Parameters<S3Client['send']>[0]) => {
          if (command instanceof PutObjectCommand) {
            built = command.input.Key as string;
            cancel = cancelTenantEnd({ ...t.deps, storage: heldCancel }, actor, tenantId, log);
            await objectDeleted.promise;
          }
          return real.send(command);
        },
      } as S3Client,
    };

    await buildTenantExport({ ...t.deps, storage: lateUpload }, { tenantId, endsOn: day.date });
    buildDone.resolve();
    await cancel;

    expect(await objectsOf(tenantId)).toEqual([built]);
    expect(await discards()).toEqual([built]);

    await tick();

    expect(await objectsOf(tenantId)).toEqual([]);
    expect(await discards()).toEqual([]);
  });

  // Guard: a discard is deleted by its own id (deleteExportDiscard, organization/queries.ts).
  it('keeps a discard recorded for the same key while the sweep removes the first', async () => {
    const { tenantId } = await makeBareTenant(t.deps);
    const key = await discarded(tenantId);
    const real = t.deps.storage.client;
    const storedAgain = {
      ...t.deps.storage,
      client: {
        send: async (command: Parameters<S3Client['send']>[0]) => {
          const result = await real.send(command);
          if (command instanceof DeleteObjectCommand) {
            await store(key);
            await insertExportDiscard(t.deps.db, tenantId, key, day.instant);
          }
          return result;
        },
      } as S3Client,
    };

    await tick({ storage: storedAgain });

    expect(await objectsOf(tenantId)).toEqual([key]);
    expect(await discards()).toEqual([key]);

    await tick();

    expect(await objectsOf(tenantId)).toEqual([]);
    expect(await discards()).toEqual([]);
  });

  // Guard: the object is deleted before the row (remove-discarded-export.ts).
  it('leaves every row while the store is down, trying one file and no more', async () => {
    const { tenantId } = await makeBareTenant(t.deps);
    const keys = [await discarded(tenantId, 2), await discarded(tenantId, 1)];
    // Nothing listens on port 1.
    const down = s3({ ...t.deps.config, S3_ENDPOINT: 'http://127.0.0.1:1' });

    await tick({ storage: down }).finally(() => down.client.destroy());

    expect(await discards()).toEqual(keys);
    expect(failures()).toEqual(['sweep: removing a discarded export failed']);
  });

  it('goes on to the newer files after one the store refuses', async () => {
    const { tenantId } = await makeBareTenant(t.deps);
    const refused = await discarded(tenantId, 2);
    await discarded(tenantId, 1);
    const refusal = Object.assign(new Error('AccessDenied'), {
      $metadata: { httpStatusCode: 403 },
    });
    const { storage } = storeThat((key) => (key === refused ? refusal : null));

    await tick({ storage });

    expect(await discards()).toEqual([refused]);
    expect(await objectsOf(tenantId)).toEqual([refused]);
    expect(failures()).toEqual(['sweep: removing a discarded export failed']);
  });

  // Guard: EXPORT_DISCARDS_PER_PASS.
  it('deletes 20 a pass, the oldest first', async () => {
    const { tenantId } = await makeBareTenant(t.deps);
    // Recorded newest first, so the order of the rows is not the order of their times.
    const keys: string[] = [];
    for (let minutesAgo = 1; minutesAgo <= 21; minutesAgo += 1) {
      keys.push(await discarded(tenantId, minutesAgo));
    }

    await tick();

    expect(await discards()).toEqual([keys[0]]);
    expect(await objectsOf(tenantId)).toEqual([keys[0]]);

    await tick();

    expect(await discards()).toEqual([]);
  });

  it('stops nothing else when the discards cannot be listed', async () => {
    const tenant = await makeTenant(t.deps, { domain: `discards-${randomUUID()}.sa` });
    await t.deps.db.deleteFrom('outbox_emails').execute();
    await t.deps.db.transaction().execute((tx) =>
      queueEmail(
        { db: tx, now: t.deps.now },
        {
          tenantId: tenant.tenantId,
          userId: tenant.gc.id,
          template: 'verify_email',
          linkPath: '/verify-email?token=discards',
        },
      ),
    );
    const rename = (from: string, to: string) =>
      sql`ALTER TABLE ${sql.table(from)} RENAME TO ${sql.table(to)}`.execute(t.ownerDb);
    await rename('tenant_export_discards', 'tenant_export_discards_away');

    const ran = await tick().finally(() =>
      rename('tenant_export_discards_away', 'tenant_export_discards'),
    );

    expect(ran).toEqual({ ran: true });
    expect(failed).toEqual(['sweep: listing discarded exports failed']);
    expect(
      await t.deps.db.selectFrom('outbox_emails').select('status').executeTakeFirstOrThrow(),
    ).toEqual({ status: 'sent' });
  });
});
