import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { insertOutboxEmail } from '../src/notifications/queries.ts';
import { useTestDeps } from './support/deps.ts';
import { submitRequest } from './support/requests.ts';
import { makeTenant } from './support/tenant.ts';

/**
 * The fire-once rule of FR-6.5 lives in the database: a second row for one request and level is
 * refused, so a repeated or doubled sweep pass cannot alert twice, whatever the code does.
 */

const t = useTestDeps();

const FOREIGN_KEY_VIOLATION = { code: '23503' };
const UNIQUE_VIOLATION = { code: '23505' };

let acme: Awaited<ReturnType<typeof makeTenant>>;
let globex: Awaited<ReturnType<typeof makeTenant>>;
let request: Awaited<ReturnType<typeof submitRequest>>;

beforeAll(async () => {
  acme = await makeTenant(t.deps, { domain: `esc-a-${randomUUID()}.sa` });
  globex = await makeTenant(t.deps, { domain: `esc-b-${randomUUID()}.sa` });
  request = await submitRequest(t.deps, acme, 'Khalid');
});

const fire = (tenantId: string, requestId: string, level: 'sla_at_risk' | 'sla_breached') =>
  t.deps.db
    .insertInto('escalations')
    .values({ tenant_id: tenantId, request_id: requestId, level, fired_at: t.deps.now() })
    .execute();

describe('escalations', () => {
  it('records each level once for a request', async () => {
    await fire(acme.tenantId, request.id, 'sla_at_risk');
    await fire(acme.tenantId, request.id, 'sla_breached');
  });

  it('refuses a second row for one request and level', async () => {
    await expect(fire(acme.tenantId, request.id, 'sla_at_risk')).rejects.toMatchObject(
      UNIQUE_VIOLATION,
    );
  });

  it("refuses a row pointing at another tenant's request", async () => {
    await expect(fire(globex.tenantId, request.id, 'sla_at_risk')).rejects.toMatchObject(
      FOREIGN_KEY_VIOLATION,
    );
  });

  it('refuses a level outside the five', async () => {
    await expect(
      t.deps.db
        .insertInto('escalations')
        // @ts-expect-error not a member of the escalation_level enum
        .values({
          tenant_id: acme.tenantId,
          request_id: request.id,
          level: 'sla_ignored',
          fired_at: t.deps.now(),
        })
        .execute(),
    ).rejects.toThrow(/escalation_level/);
  });

  it.each([
    'sla_breached',
    'sla_breached_escalated',
    'notice_breached',
    'approval_requested',
  ] as const)('accepts the %s email only with a request', async (template) => {
    const insert = (requestId: string | null) =>
      insertOutboxEmail(t.deps.db, {
        tenantId: acme.tenantId,
        userId: acme.gc.id,
        template,
        linkPath: `/requests/${request.id}`,
        requestId,
        at: t.deps.now(),
      });

    await expect(insert(null)).rejects.toThrow(/outbox_emails_request_matches_template/);
    await insert(request.id);
  });
});
