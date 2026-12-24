import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { beforeEach, describe, expect, it } from 'vitest';
import { liveDay, useLiveDay, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  clearOperators,
  runWhileActorChanges,
} from '../../../test/support/operators.ts';
import { makeBareTenant } from '../../../test/support/tenant.ts';
import {
  addCustomerContact,
  deletionDay,
  endDateOnDay,
  endsOnOf,
  lastReadOnlyDay,
  markDeleted,
  openSuspensionRow,
  setEndsOn,
} from '../../../test/support/tenant-lifecycle.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { S3_TIMEOUT_MS, s3 } from '../../platform/storage/s3.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { addDays, riyadhDate } from '../core/tenant-lifecycle.ts';
import { findTenantAccess } from '../tenant-access.ts';
import { buildTenantExport } from './build-tenant-export.ts';
import { cancelTenantEnd } from './cancel-tenant-end.ts';
import { setTenantEndDate } from './set-tenant-end-date.ts';

const day = useLiveDay(() => t.deps.db);
const quietLog = { error: () => {} };
const t = useTestDeps({ now: () => day.instant });
beforeEach(() => clearOperators(t.ownerUrl));

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Refusal)) throw new Error(`expected a Refusal, got ${String(error)}`);
  return error;
}

const actionsOf = async (table: 'audit_events' | 'operator_events', tenantId: string) =>
  (
    await t.deps.db
      .selectFrom(table)
      .select('action')
      .where('tenant_id', '=', tenantId)
      .orderBy('id')
      .execute()
  ).map((r) => r.action);

function assertNoDb(): never {
  throw new Error('the database was used before the permission check');
}

async function setUp(role: 'owner' | 'billing' | 'support' = 'owner') {
  const operator = await addActiveOperator(t.deps, { at: day.instant, role });
  const tenant = await makeBareTenant(t.deps);
  await addCustomerContact(t.deps.db, tenant.tenantId, day.instant);
  return { actor: { operatorId: operator.operatorId, role }, tenantId: tenant.tenantId };
}

async function expectNothingWritten(tenantId: string) {
  expect(await actionsOf('audit_events', tenantId)).toEqual([]);
  expect(await actionsOf('operator_events', tenantId)).toEqual([]);
}

/**
 * The deletion day on the database's own date while the pinned app clock still says the tenant is
 * only read only or open: the case of a cancel that read the app clock just before midnight.
 */
async function databaseDueEndDate(): Promise<string> {
  return endDateOnDay((await liveDay(t.deps.db)).date, deletionDay);
}

async function setAttempts(tenantId: string, attempts: number) {
  await t.deps.db
    .updateTable('tenants')
    .set({ deletion_attempts: attempts })
    .where('id', '=', tenantId)
    .execute();
}

describe('an end change against the deletion run (requireDeletionNotStarted)', () => {
  // An app clock 40 days behind the database: by it, a tenant on its deletion day by the
  // database's date has not even started its end, so only the database's date can refuse.
  const behind = () => ({
    ...t.deps,
    now: fixedNow(new Date(day.instant.getTime() - 40 * 86_400_000)),
  });

  it('refuses cancel and set when the database date says the deletion day has come, the app clock behind', async () => {
    const { actor, tenantId } = await setUp();
    const endsOn = await databaseDueEndDate();
    await setEndsOn(t.ownerDb, tenantId, endsOn);
    const deps = behind();
    expect(await findTenantAccess(t.deps.db, tenantId, deps.now())).toBe('open');

    const cancel = await refusal(cancelTenantEnd(deps, actor, tenantId, quietLog));
    const set = await refusal(
      setTenantEndDate(deps, actor, tenantId, { endsOn: addDays(riyadhDate(deps.now()), 5) }),
    );

    expect([cancel.kind, cancel.code, set.kind, set.code]).toEqual([
      'conflict',
      'invalid_transition',
      'conflict',
      'invalid_transition',
    ]);
    expect(await endsOnOf(t.deps.db, tenantId)).toBe(endsOn);
    await expectNothingWritten(tenantId);
  });

  it('refuses cancel and set once the run has marked the tenant, even when the date is not due', async () => {
    const { actor, tenantId } = await setUp();
    const endsOn = addDays(day.date, 10);
    await setEndsOn(t.ownerDb, tenantId, endsOn);
    await setAttempts(tenantId, 1);

    const cancel = await refusal(cancelTenantEnd(t.deps, actor, tenantId, quietLog));
    const set = await refusal(
      setTenantEndDate(t.deps, actor, tenantId, { endsOn: addDays(day.date, 12) }),
    );

    expect([cancel.code, set.code]).toEqual(['invalid_transition', 'invalid_transition']);
    expect(await endsOnOf(t.deps.db, tenantId)).toBe(endsOn);
    await expectNothingWritten(tenantId);
  });
});

describe('cancelTenantEnd', () => {
  it('clears the end date and writes tenant.end_cancelled in both records, as Watheeq in the tenant record', async () => {
    const { actor, tenantId } = await setUp();
    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: day.date });
    expect(await findTenantAccess(t.deps.db, tenantId, day.instant)).toBe('read_only');

    await cancelTenantEnd(t.deps, actor, tenantId, quietLog);

    expect(await endsOnOf(t.deps.db, tenantId)).toBeNull();
    expect(await findTenantAccess(t.deps.db, tenantId, day.instant)).toBe('open');
    expect(await actionsOf('audit_events', tenantId)).toEqual([
      'tenant.end_set',
      'tenant.end_cancelled',
    ]);
    expect(await actionsOf('operator_events', tenantId)).toEqual([
      'tenant.end_set',
      'tenant.end_cancelled',
    ]);
    const audit = await t.deps.db
      .selectFrom('audit_events')
      .select(['actor_id', 'actor_kind', 'data'])
      .where('tenant_id', '=', tenantId)
      .where('action', '=', 'tenant.end_cancelled')
      .executeTakeFirstOrThrow();
    expect(audit).toEqual({ actor_id: null, actor_kind: 'watheeq', data: {} });
  });

  it('returns a suspended tenant to suspended, nothing lost', async () => {
    const { actor, tenantId } = await setUp();
    await openSuspensionRow(t.deps.db, tenantId, day.instant);
    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: day.date });

    await cancelTenantEnd(t.deps, actor, tenantId, quietLog);

    expect(await findTenantAccess(t.deps.db, tenantId, day.instant)).toBe('suspended');
    const contacts = await t.deps.db
      .selectFrom('customer_contacts')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .execute();
    expect(contacts).toHaveLength(1);
  });

  it('works on the last read-only day of the window', async () => {
    const { actor, tenantId } = await setUp();
    await setEndsOn(t.ownerDb, tenantId, endDateOnDay(day.date, lastReadOnlyDay));

    await cancelTenantEnd(t.deps, actor, tenantId, quietLog);

    expect(await endsOnOf(t.deps.db, tenantId)).toBeNull();
  });

  it.each([
    ['deleting (on the deletion day)', deletionDay, false],
    ['deleting (the day after it)', deletionDay + 1, false],
    ['deleted', deletionDay + 12, true],
  ] as const)(
    'refuses a tenant that is %s with 409 invalid_transition, writing nothing (guard: the deletion day check)',
    async (_name, onDay, deleted) => {
      const { actor, tenantId } = await setUp();
      const endsOn = endDateOnDay(day.date, onDay);
      await setEndsOn(t.ownerDb, tenantId, endsOn);
      if (deleted) await markDeleted(t.deps.db, tenantId, day.instant);

      const error = await refusal(cancelTenantEnd(t.deps, actor, tenantId, quietLog));

      expect(error).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
      expect(await endsOnOf(t.deps.db, tenantId)).toBe(endsOn);
      await expectNothingWritten(tenantId);
    },
  );

  it('answers a tenant with no end date without writing anything', async () => {
    const { actor, tenantId } = await setUp();

    await cancelTenantEnd(t.deps, actor, tenantId, quietLog);

    await expectNothingWritten(tenantId);
  });

  it.each(['billing', 'support'] as const)(
    'refuses %s with 403, writing nothing (guard: the Owner-only permission)',
    async (role) => {
      const { actor, tenantId } = await setUp(role);
      await setEndsOn(t.ownerDb, tenantId, addDays(day.date, 5));

      const error = await refusal(cancelTenantEnd(t.deps, actor, tenantId, quietLog));

      expect(error.kind).toBe('forbidden');
      expect(await endsOnOf(t.deps.db, tenantId)).toBe(addDays(day.date, 5));
      await expectNothingWritten(tenantId);
    },
  );

  it.each(['billing', 'support'] as const)(
    'refuses %s with 403 before any database use (guard: requireOperatorPermission in cancelTenantEnd)',
    async (role) => {
      const { actor } = await setUp(role);
      const noDb = new Proxy({}, { get: () => assertNoDb() }) as typeof t.deps.db;

      const error = await refusal(
        cancelTenantEnd(
          { db: noDb, now: t.deps.now, storage: t.deps.storage },
          actor,
          '00000000-0000-7000-8000-000000000000',
          quietLog,
        ),
      );

      expect(error.kind).toBe('forbidden');
    },
  );

  it('refuses an unknown tenant with 404', async () => {
    const { actor } = await setUp();
    const error = await refusal(
      cancelTenantEnd(t.deps, actor, '00000000-0000-7000-8000-000000000000', quietLog),
    );
    expect(error.kind).toBe('not_found');
  });

  async function twoOwnersAndATenant(endsOn: string) {
    const a = await addActiveOperator(t.deps, { at: day.instant, role: 'owner' });
    const b = await addActiveOperator(t.deps, { at: day.instant, role: 'owner' });
    const tenant = await makeBareTenant(t.deps);
    await addCustomerContact(t.deps.db, tenant.tenantId, day.instant);
    await setEndsOn(t.ownerDb, tenant.tenantId, endsOn);
    return {
      tenantId: tenant.tenantId,
      first: { operatorId: a.operatorId, role: 'owner' } as const,
      second: { operatorId: b.operatorId, role: 'owner' } as const,
      holdBoth: () =>
        heldOpen(t.deps.db, (tx) =>
          tx
            .selectFrom('operators')
            .select('id')
            .where('id', 'in', [a.operatorId, b.operatorId])
            .forUpdate()
            .execute(),
        ),
    };
  }

  it('records one cancel when two Owners cancel at once (guard: findTenantRowForUpdate in cancelTenantEnd)', async () => {
    const { tenantId, first, second, holdBoth } = await twoOwnersAndATenant(addDays(day.date, 5));
    const holder = await holdBoth();
    const racing = Promise.allSettled([
      cancelTenantEnd(t.deps, first, tenantId, quietLog),
      cancelTenantEnd(t.deps, second, tenantId, quietLog),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    const results = await racing;

    expect(where).toBe('blocked');
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await endsOnOf(t.deps.db, tenantId)).toBeNull();
    for (const table of ['audit_events', 'operator_events'] as const) {
      expect(await actionsOf(table, tenantId)).toEqual(['tenant.end_cancelled']);
    }
  });

  it('keeps the stored date equal to the last event when a set races a cancel (a consistency check, not a guard proof)', async () => {
    const { tenantId, first, second, holdBoth } = await twoOwnersAndATenant(addDays(day.date, 5));
    const newDate = addDays(day.date, 20);
    const holder = await holdBoth();
    const racing = Promise.allSettled([
      setTenantEndDate(t.deps, first, tenantId, { endsOn: newDate }),
      cancelTenantEnd(t.deps, second, tenantId, quietLog),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    const results = await racing;

    expect(where).toBe('blocked');
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const events = await t.deps.db
      .selectFrom('operator_events')
      .select(['action', 'data'])
      .where('tenant_id', '=', tenantId)
      .orderBy('id')
      .execute();
    expect(events).toHaveLength(2);
    const last = events.at(-1);
    expect(await endsOnOf(t.deps.db, tenantId)).toBe(
      last?.action === 'tenant.end_set' ? newDate : null,
    );
  });

  it.each([
    ['deactivated', 'unauthenticated'],
    ['demoted', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the cancel waits, writing nothing (guard: lockOperatorCaller in cancelTenantEnd)',
    async (change, kind) => {
      const tenant = await makeBareTenant(t.deps);
      await setEndsOn(t.ownerDb, tenant.tenantId, addDays(day.date, 5));
      const { where, error } = await runWhileActorChanges(t.deps, change, day.instant, (actor) =>
        cancelTenantEnd(t.deps, actor, tenant.tenantId, quietLog),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      expect(await endsOnOf(t.deps.db, tenant.tenantId)).toBe(addDays(day.date, 5));
      await expectNothingWritten(tenant.tenantId);
    },
  );
});

describe('a cancel removes the stored export', () => {
  const objectsOf = async (tenantId: string) =>
    (
      await t.deps.storage.client.send(
        new ListObjectsV2Command({
          Bucket: t.deps.storage.bucket,
          Prefix: `exports/${tenantId}/`,
        }),
      )
    ).Contents?.map((object) => object.Key) ?? [];
  const discardsOf = async (tenantId: string) =>
    (
      await t.deps.db
        .selectFrom('tenant_export_discards')
        .select('storage_key')
        .where('tenant_id', '=', tenantId)
        .execute()
    ).map((row) => row.storage_key);
  const keyOnRow = async (tenantId: string) =>
    (
      await t.deps.db
        .selectFrom('tenant_exports')
        .select('storage_key')
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow()
    ).storage_key as string;

  /** A tenant that ends today, with its export built and stored. */
  async function endedAndBuilt() {
    const made = await setUp();
    await setTenantEndDate(t.deps, made.actor, made.tenantId, { endsOn: day.date });
    await buildTenantExport(t.deps, { tenantId: made.tenantId, endsOn: day.date });
    return { ...made, key: await keyOnRow(made.tenantId) };
  }

  /** A store that accepts each request and never answers. */
  async function hangingStore() {
    const server = createServer(() => {});
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const storage = s3({ ...t.deps.config, S3_ENDPOINT: `http://127.0.0.1:${port}` });
    const close = () => {
      storage.client.destroy();
      server.closeAllConnections();
      server.close();
    };
    return { storage, close };
  }

  const refusingStore = async () => ({
    storage: { ...t.deps.storage, bucket: 'watheeq-no-such-bucket' },
    close: () => {},
  });

  it('deletes the object under its exact key and keeps no discard', async () => {
    const { actor, tenantId, key } = await endedAndBuilt();
    // Another file of the same date: a delete by prefix would take it too.
    const other = `exports/${tenantId}/${day.date}/another-build/export.zip`;
    await t.deps.storage.client.send(
      new PutObjectCommand({ Bucket: t.deps.storage.bucket, Key: other, Body: 'other' }),
    );
    expect(await objectsOf(tenantId)).toContain(key);

    await cancelTenantEnd(t.deps, actor, tenantId, quietLog);

    expect(await objectsOf(tenantId)).toEqual([other]);
    expect(await discardsOf(tenantId)).toEqual([]);
  });

  it('keeps no discard for a build that stored nothing', async () => {
    const { actor, tenantId } = await setUp();
    await setTenantEndDate(t.deps, actor, tenantId, { endsOn: day.date });
    const { storage } = await refusingStore();
    await expect(
      buildTenantExport({ ...t.deps, storage }, { tenantId, endsOn: day.date }),
    ).rejects.toThrow();

    await cancelTenantEnd(t.deps, actor, tenantId, quietLog);

    expect(await discardsOf(tenantId)).toEqual([]);
  });

  // Guard: the discard insert in cancelTenantEnd (cancel-tenant-end.ts).
  it.each([
    ['refuses', refusingStore],
    ['hangs past the timeout', hangingStore],
  ] as const)(
    'still cancels when the store %s, leaving the discard and logging the failure',
    async (_name, broken) => {
      const { actor, tenantId, key } = await endedAndBuilt();
      const logged: unknown[][] = [];
      const log = { error: (...entry: unknown[]) => void logged.push(entry) };
      const { storage, close } = await broken();
      const deps: Pick<Deps, 'db' | 'now' | 'storage'> = { ...t.deps, storage };
      const started = performance.now();

      await cancelTenantEnd(deps, actor, tenantId, log).finally(close);

      expect(performance.now() - started).toBeLessThan(S3_TIMEOUT_MS + 3_000);
      expect(await endsOnOf(t.deps.db, tenantId)).toBeNull();
      expect(await findTenantAccess(t.deps.db, tenantId, day.instant)).toBe('open');
      expect(await discardsOf(tenantId)).toEqual([key]);
      expect(await objectsOf(tenantId)).toEqual([key]);
      expect(logged).toEqual([
        [{ tenantId, err: expect.anything() }, 'removing a cancelled export failed'],
      ]);
    },
    // The hanging case waits out the real store timeout.
    S3_TIMEOUT_MS * 3,
  );
});
