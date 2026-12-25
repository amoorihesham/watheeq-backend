import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { createTenant } from '../src/organization/commands/create-tenant.ts';
import { deleteTenantData } from '../src/organization/commands/delete-tenant-data.ts';
import { renameTenant } from '../src/organization/commands/rename-tenant.ts';
import { addDays } from '../src/organization/core/tenant-lifecycle.ts';
import { loadContract } from '../src/platform/contract/contract.ts';
import { assertMatchesContract } from './support/contract-response.ts';
import { DEMO_INSTANT, liveDay, useTestDeps } from './support/deps.ts';
import { addActiveOperator, authenticatorCode } from './support/operators.ts';
import { TEST_PASSWORD } from './support/tenant.ts';
import {
  addCustomerContact,
  deletionDay,
  endDateOnDay,
  setEndsOn,
} from './support/tenant-lifecycle.ts';

/**
 * FR-O6.5, NFR-O4: from the deletion day (the database's Riyadh date, or once the deletion run has
 * marked the tenant) until its data is gone, and after that for the tombstone, every operator
 * command that takes a tenant is 409 `invalid_transition` and writes nothing. The read still
 * answers, and shows `deleting` or `deleted` with the dates.
 *
 * The walk starts from the contract: every operation under `/tenants/{id}` must be in exactly one
 * list below, so a new one fails `every tenant operation is classified` until a person decides.
 * The three states are built as production builds them: the database's own date moved with an end
 * date set through the owner connection (the app clock is pinned weeks behind, so only the
 * database's date can say the deletion day has come), the run's mark, and the real
 * `deleteTenantData`.
 *
 * Mutations (each removed alone, restored after; counts in docs/phases/phase-11.md notes):
 * `requireTenantNotClosed` in each of renameTenant, changeTenantSuspension (suspend and resume),
 * setTenantContacts, setTenantEndDate, cancelTenantEnd, and `requireTenantCanAcceptInvite`
 * (resend and change); `requireDeletionNotStarted` inside `requireTenantNotClosed`.
 */
const t = useTestDeps();
const contract = loadContract('operator');
let app: ReturnType<typeof buildApp>;
let cookie = '';

const NEW_NAME = 'Renamed Co';
const NEW_CONTACTS = [{ name: 'Beta Example', email: 'beta@customer.example', locale: 'en' }];

/** Operations that change a tenant, with a body that passes the schema, so the 409 is what answers. */
const REFUSED: Record<string, { body: () => Promise<object | undefined> | object | undefined }> = {
  renameTenant: { body: () => ({ name: NEW_NAME }) },
  resendTenantAdminInvite: { body: () => undefined },
  changeTenantAdminInvite: { body: () => ({ adminEmail: `new-${randomUUID()}@moved.example` }) },
  suspendTenant: { body: () => undefined },
  resumeTenant: { body: () => undefined },
  setTenantContacts: { body: () => ({ contacts: NEW_CONTACTS }) },
  setTenantEndDate: {
    body: async () => ({ endsOn: addDays((await liveDay(t.deps.db)).date, 60) }),
  },
  cancelTenantEnd: { body: () => undefined },
};
/** Operations that only read the tenant. */
const READS = new Set(['getTenant', 'listTenantDeletionRuns']);

type State = 'deleting by the database date' | 'deleting by the run mark' | 'deleted';
const STATES: State[] = ['deleting by the database date', 'deleting by the run mark', 'deleted'];

beforeAll(async () => {
  app = buildApp(t.deps);
  await app.ready();
  const owner = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
  const res = await app.inject({
    method: 'POST',
    url: '/op/auth/login',
    payload: {
      email: owner.email,
      password: TEST_PASSWORD,
      code: authenticatorCode(owner.secret, DEMO_INSTANT),
    },
    headers: { host: 'ops.localhost', origin: t.deps.config.OPERATOR_APP_BASE_URL },
  });
  cookie = `watheeq_ops_session=${res.cookies.find((c) => c.name === 'watheeq_ops_session')?.value}`;
});
afterAll(() => app.close());

async function seed(state: State): Promise<string> {
  const { operatorId } = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
  const domain = `gone-${randomUUID().slice(0, 8)}.sa`;
  const tenantId = await createTenant(
    t.deps,
    { operatorId, role: 'owner' },
    { name: 'Gone Co', adminEmail: `admin@${domain}`, adminName: 'Admin', domain },
  );
  await addCustomerContact(t.deps.db, tenantId, DEMO_INSTANT);
  const today = (await liveDay(t.deps.db)).date;
  if (state === 'deleting by the run mark') {
    await setEndsOn(t.ownerDb, tenantId, addDays(today, 60));
    await t.ownerDb
      .updateTable('tenants')
      .set({ deletion_attempts: 1 })
      .where('id', '=', tenantId)
      .execute();
    return tenantId;
  }
  await setEndsOn(t.ownerDb, tenantId, endDateOnDay(today, deletionDay));
  if (state === 'deleted') {
    await deleteTenantData(t.deps, tenantId, { backupRetentionDays: 25 });
  }
  return tenantId;
}

/** Every row of the tenant in every table that names it, plus the whole operator record. */
async function written(tenantId: string): Promise<Record<string, unknown>> {
  const { rows: tables } = await sql<{ table_name: string }>`
    SELECT c.table_name FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = 'public'
     WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND t.table_type = 'BASE TABLE'
     ORDER BY c.table_name`.execute(t.deps.db);
  const out: Record<string, unknown> = {};
  for (const { table_name: table } of tables) {
    const { rows } = await sql`
      SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]') AS rows
        FROM ${sql.id(table)} x WHERE tenant_id = ${tenantId}`.execute(t.deps.db);
    out[table] = rows[0];
  }
  for (const table of ['tenants', 'operator_events', 'operator_outbox_emails']) {
    const { rows } = await sql`
      SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]') AS rows
        FROM ${sql.id(table)} x`.execute(t.deps.db);
    out[table] = rows[0];
  }
  return out;
}

function send(operationId: string, tenantId: string, body: object | undefined) {
  const op = contract.operation(operationId);
  return app.inject({
    method: op.method as 'GET' | 'POST' | 'PUT',
    url: `/op${op.path.replace('{id}', tenantId)}`,
    headers: {
      host: 'ops.localhost',
      cookie,
      ...(op.method === 'GET' ? {} : { origin: t.deps.config.OPERATOR_APP_BASE_URL }),
    },
    ...(body ? { payload: body } : {}),
  });
}

describe('operator commands on a deleting or deleted tenant', () => {
  it('every tenant operation is classified', () => {
    const takingATenant = contract.operationIds.filter((id) =>
      contract.operation(id).path.startsWith('/tenants/{id}'),
    );
    const classified = new Set([...Object.keys(REFUSED), ...READS]);
    expect(takingATenant.filter((id) => !classified.has(id))).toEqual([]);
    expect([...classified].filter((id) => !takingATenant.includes(id))).toEqual([]);
  });

  it('refuses on the app clock too: past the deletion day by the app, day 5 of the end by the database (the closed check of requireTenantNotClosed)', async () => {
    const tenantId = await seed('deleting by the run mark');
    const today = (await liveDay(t.deps.db)).date;
    await setEndsOn(t.ownerDb, tenantId, addDays(today, -4));
    await t.ownerDb
      .updateTable('tenants')
      .set({ deletion_attempts: 0 })
      .where('id', '=', tenantId)
      .execute();
    const ahead = new Date(`${addDays(today, 40)}T09:00:00Z`);
    const { operatorId } = await addActiveOperator(t.deps, { at: ahead, role: 'owner' });

    await expect(
      renameTenant({ db: t.deps.db, now: () => ahead }, { operatorId, role: 'owner' }, tenantId, {
        name: NEW_NAME,
      }),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
  });

  describe.each(STATES)('a tenant that is %s', (state) => {
    let tenantId = '';
    beforeAll(async () => {
      tenantId = await seed(state);
    });

    it.each(Object.keys(REFUSED))(
      '%s answers 409 invalid_transition and writes nothing',
      async (id) => {
        const before = await written(tenantId);

        const res = await send(id, tenantId, await REFUSED[id]?.body());

        expect(res.statusCode).toBe(409);
        expect(JSON.parse(res.body)).toMatchObject({ code: 'invalid_transition' });
        assertMatchesContract(id, res, contract);
        expect(await written(tenantId)).toEqual(before);
      },
    );

    it('listTenantDeletionRuns answers the records of its runs', async () => {
      const res = await send('listTenantDeletionRuns', tenantId, undefined);

      expect(res.statusCode).toBe(200);
      assertMatchesContract('listTenantDeletionRuns', res, contract);
      const results = JSON.parse(res.body).items.map((x: { result: string }) => x.result);
      // Only the deleted tenant was run: the other two states seed no record.
      expect(results).toEqual(state === 'deleted' ? ['succeeded'] : []);
    });

    // The view derives its state from the app clock, so it runs on an app at the database's day.
    // The mark alone (an end date still 60 days away) cannot happen in production: the database
    // refuses such a date once due, and the run marks only a due tenant. The view's state does not
    // read the mark, and `deletion` is null for a first open run (tenant-view.test.ts), so that
    // state has no view case at all rather than a skipped one.
    if (state !== 'deleting by the run mark') {
      it('getTenant and listTenants show it with its dates', async () => {
        const day = await liveDay(t.deps.db);
        const live = buildApp({ ...t.deps, now: () => day.instant });
        await live.ready();
        try {
          const owner = await addActiveOperator(t.deps, { at: day.instant, role: 'owner' });
          const login = await live.inject({
            method: 'POST',
            url: '/op/auth/login',
            payload: {
              email: owner.email,
              password: TEST_PASSWORD,
              code: authenticatorCode(owner.secret, day.instant),
            },
            headers: { host: 'ops.localhost', origin: t.deps.config.OPERATOR_APP_BASE_URL },
          });
          const liveCookie = `watheeq_ops_session=${login.cookies.find((c) => c.name === 'watheeq_ops_session')?.value}`;
          const headers = { host: 'ops.localhost', cookie: liveCookie };

          const view = await live.inject({
            method: 'GET',
            url: `/op/tenants/${tenantId}`,
            headers,
          });
          expect(view.statusCode).toBe(200);
          assertMatchesContract('getTenant', view, contract);
          const tenant = JSON.parse(view.body);
          const deleted = state === 'deleted';
          expect(tenant.state).toBe(deleted ? 'deleted' : 'deleting');
          expect(tenant.deletesOn).toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/));
          expect(tenant.deletedOn === null).toBe(!deleted);
          expect(tenant.backupsExpireOn === null).toBe(!deleted);
          // The deleted tenant had one real run; no run touched the one deleting by its date.
          expect(tenant.deletion).toEqual(
            deleted
              ? {
                  result: 'succeeded',
                  attempts: 1,
                  lastRunAt: expect.any(String),
                  nextRunAt: null,
                  stopped: false,
                }
              : null,
          );

          const list = await live.inject({ method: 'GET', url: '/op/tenants?limit=100', headers });
          assertMatchesContract('listTenants', list, contract);
          const listed = JSON.parse(list.body).items.find((x: { id: string }) => x.id === tenantId);
          expect(listed).toMatchObject({
            state: tenant.state,
            deletesOn: tenant.deletesOn,
            deletedOn: tenant.deletedOn,
            backupsExpireOn: tenant.backupsExpireOn,
            deletion: tenant.deletion,
          });
        } finally {
          await live.close();
        }
      });
    }
  });
});
