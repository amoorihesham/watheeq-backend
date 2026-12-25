import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useLiveDay, useTestDeps } from '../../test/support/deps.ts';
import {
  addActiveOperator,
  authenticatorCode,
  clearOperators,
} from '../../test/support/operators.ts';
import { makeBareTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import {
  addCustomerContact,
  deletionDay,
  endDateOnDay,
  setEndsOn,
} from '../../test/support/tenant-lifecycle.ts';
import { buildApp } from '../app.ts';
import { loadContract } from '../platform/contract/contract.ts';
import { fixedNow } from '../platform/time/now.ts';
import { deleteTenantData } from './commands/delete-tenant-data.ts';
import { recordDeletionFailure } from './commands/record-deletion-failure.ts';
import { insertTenantDeletionRun } from './queries.ts';
import { getTenantView } from './tenant-view.ts';

const day = useLiveDay(() => t.deps.db);
const t = useTestDeps({ now: () => day.instant });
const contract = loadContract('operator');
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  app = buildApp(t.deps);
  await app.ready();
});
beforeEach(() => clearOperators(t.ownerUrl));
afterAll(() => app.close());

async function runsOf(tenantId: string) {
  const operator = await addActiveOperator(t.deps, { at: day.instant, role: 'support' });
  const headers = { host: 'ops.localhost', origin: t.deps.config.OPERATOR_APP_BASE_URL };
  const login = await app.inject({
    method: 'POST',
    url: '/op/auth/login',
    payload: {
      email: operator.email,
      password: TEST_PASSWORD,
      code: authenticatorCode(operator.secret, day.instant),
    },
    headers,
  });
  const cookie = login.cookies.find((c) => c.name === 'watheeq_ops_session')?.value;
  const res = await app.inject({
    method: 'GET',
    url: `/op/tenants/${tenantId}/deletion-runs`,
    headers: { ...headers, cookie: `watheeq_ops_session=${cookie}` },
  });
  assertMatchesContract('listTenantDeletionRuns', res, contract);
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

/** An instant `days` whole days after the case's own. */
const later = (days: number) => new Date(day.instant.getTime() + days * 86_400_000);

async function dueTenant() {
  const { tenantId } = await makeBareTenant(t.deps);
  await addCustomerContact(t.deps.db, tenantId, day.instant);
  await setEndsOn(t.ownerDb, tenantId, endDateOnDay(day.date, deletionDay));
  return tenantId;
}

const failRun = (tenantId: string, days: number) =>
  recordDeletionFailure({ db: t.deps.db, now: fixedNow(later(days)) }, tenantId);

const failed = (days: number) => ({
  id: expect.any(String),
  startedAt: later(days).toISOString(),
  finishedAt: later(days).toISOString(),
  result: 'failed',
});

/**
 * Guards: the existence check in `list-tenant-deletion-runs.ts`, and the tenant filter and the
 * order of `findTenantDeletionRuns` in `queries.ts`. Mutation counts are in the phase 12 notes.
 */
describe('GET /tenants/{id}/deletion-runs', () => {
  it('is 404 for an unknown tenant', async () => {
    const res = await runsOf('00000000-0000-7000-8000-000000000000');

    expect([res.status, res.body.code]).toEqual([404, 'not_found']);
  });

  it('answers an empty list for a tenant no run has touched, whatever other tenants have', async () => {
    await failRun(await dueTenant(), 0);
    const { tenantId } = await makeBareTenant(t.deps);

    expect(await runsOf(tenantId)).toEqual({ status: 200, body: { items: [] } });
  });

  it('answers the 6 failed runs of a stopped tenant, newest first', async () => {
    const tenantId = await dueTenant();
    for (const days of [0, 1, 2, 3, 4, 5]) await failRun(tenantId, days);

    const res = await runsOf(tenantId);

    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([5, 4, 3, 2, 1, 0].map(failed));
    expect((await getTenantView(t.deps, tenantId))?.deletion).toEqual({
      result: 'failed',
      attempts: 6,
      lastRunAt: later(5).toISOString(),
      nextRunAt: null,
      stopped: true,
    });
  });

  it('keeps the records of a deleted tenant, the successful run first', async () => {
    const tenantId = await dueTenant();
    await failRun(tenantId, 0);
    await deleteTenantData({ ...t.deps, now: fixedNow(later(1)) }, tenantId, {
      backupRetentionDays: 25,
    });

    const res = await runsOf(tenantId);

    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([{ ...failed(1), result: 'succeeded' }, failed(0)]);
  });

  it('answers an open record with a null finishedAt and result', async () => {
    const tenantId = await dueTenant();
    await insertTenantDeletionRun(t.deps.db, tenantId, day.instant);

    expect((await runsOf(tenantId)).body.items).toEqual([
      {
        id: expect.any(String),
        startedAt: day.instant.toISOString(),
        finishedAt: null,
        result: null,
      },
    ]);
  });

  it('orders two runs that started at the same instant by ID, newest first', async () => {
    const tenantId = await dueTenant();
    const lower = '01933b6e-0000-7000-8000-0000000000a1';
    const higher = '01933b6e-0000-7000-8000-0000000000a2';
    // The lower ID goes in first, so the order rows were written in is not the answer.
    for (const id of [lower, higher]) {
      await t.deps.db
        .insertInto('tenant_deletion_runs')
        .values({
          id,
          tenant_id: tenantId,
          started_at: day.instant,
          finished_at: day.instant,
          result: 'failed',
        })
        .execute();
    }

    const { items } = (await runsOf(tenantId)).body;

    expect(items.map((run: { id: string }) => run.id)).toEqual([higher, lower]);
  });
});
