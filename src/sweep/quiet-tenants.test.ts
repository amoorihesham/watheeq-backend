import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { clearMailTo, mailTo } from '../../test/support/mailpit.ts';
import { addRequester, makeTenantWithoutSection } from '../../test/support/tenant.ts';
import { deletionDay, endDateOnDay } from '../../test/support/tenant-lifecycle.ts';
import { permissionsOf } from '../core/permissions.ts';
import { queueEmail } from '../notifications/commands/queue-email.ts';
import { sendOutboxEmail } from '../notifications/commands/send-outbox-email.ts';
import { findDueEmails } from '../notifications/due-emails.ts';
import { riyadhDate } from '../organization/core/tenant-lifecycle.ts';
import { fixedNow } from '../platform/time/now.ts';
import { createRequest } from '../requests/commands/create-request.ts';
import {
  fireEscalations,
  listEscalationCandidates,
} from '../requests/commands/fire-escalations.ts';

/**
 * FR-O5.2, ADR 0017: a suspended, read-only, or deleting tenant gets no escalation alerts and no
 * request emails from the sweep, and nothing is recorded, so what crossed meanwhile fires on the
 * first pass after it is open again. Its sign-in emails still go out.
 *
 * Mutations (each removed alone, restored after; results in docs/phases/phase-11.md notes):
 * - the `quiet.has` skip in `listEscalationCandidates`: the "lists no escalation" cases go red;
 * - the access check under the lock in `fireEscalations`: the "commits after the listing" case goes red;
 * - the quiet filter in `selectDueEmailIds`: the held-email case goes red;
 * - `reset_password` or `account_exists` in `SENT_WHILE_QUIET`: the held-email case goes red (it is held).
 */
const t = useTestDeps();

const LATER = new Date(DEMO_INSTANT.getTime() + 30 * 24 * 60 * 60_000);
const getLater = () => ({ ...t.deps, now: fixedNow(LATER) });
// Sunday 16:00 Riyadh, 6 hours after the request is submitted at DEMO_INSTANT (Sunday 10:00). The
// notice is 8 working hours (480 counted minutes): Sunday counts until 17:00 (420), so 70% (336
// minutes, 15:36) has passed and 100% (Monday 09:00) has not.
const PAST_70_BEFORE_100 = new Date('2026-11-08T13:00:00Z');
const atRiskPass = () => ({ ...t.deps, now: fixedNow(PAST_70_BEFORE_100) });

let tenant: Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let requestId: string;

const suspend = () =>
  t.deps.db
    .insertInto('tenant_suspensions')
    .values({ tenant_id: tenant.tenantId, started_at: t.deps.now() })
    .execute();
const resume = () =>
  t.deps.db
    .updateTable('tenant_suspensions')
    .set({ ended_at: t.deps.now() })
    .where('tenant_id', '=', tenant.tenantId)
    .where('ended_at', 'is', null)
    .execute();
const setEnd = (endsOn: string | null) =>
  t.ownerDb
    .updateTable('tenants')
    .set({ ends_on: endsOn })
    .where('id', '=', tenant.tenantId)
    .execute();
const setDeletedAt = (at: Date | null) =>
  t.deps.db
    .updateTable('tenants')
    .set({ deleted_at: at })
    .where('id', '=', tenant.tenantId)
    .execute();
const escalationsOfRequest = () =>
  t.deps.db.selectFrom('escalations').select('level').where('request_id', '=', requestId).execute();
const gcAlerts = () =>
  t.deps.db
    .selectFrom('notifications')
    .select(['id', 'kind'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('user_id', '=', tenant.gc.id)
    .execute();

function queue(template: 'reset_password' | 'account_exists' | 'request_accepted') {
  return t.deps.db.transaction().execute((tx) =>
    queueEmail(
      { db: tx, now: t.deps.now },
      template === 'request_accepted'
        ? {
            tenantId: tenant.tenantId,
            userId: tenant.gc.id,
            template,
            requestId,
            linkPath: `/requests/${requestId}`,
          }
        : { tenantId: tenant.tenantId, userId: tenant.gc.id, template, linkPath: '/reset/x' },
    ),
  );
}

const dueOfTenant = async () =>
  (await findDueEmails(getLater())).filter((email) => email.tenantId === tenant.tenantId);
const listedAt = async (deps: ReturnType<typeof getLater>) =>
  (await listEscalationCandidates(deps, { error: () => {} })).filter(
    (candidate) => candidate.tenantId === tenant.tenantId,
  );
const listed = () => listedAt(getLater());

const closeSuspensions = () =>
  t.deps.db
    .updateTable('tenant_suspensions')
    .set({ ended_at: t.deps.now() })
    .where('tenant_id', '=', tenant.tenantId)
    .where('ended_at', 'is', null)
    .execute();

async function resetCase() {
  await t.deps.db.deleteFrom('escalations').where('request_id', '=', requestId).execute();
  await t.deps.db.deleteFrom('notifications').where('tenant_id', '=', tenant.tenantId).execute();
  await t.deps.db.deleteFrom('outbox_emails').where('tenant_id', '=', tenant.tenantId).execute();
}

describe('a quiet tenant in the sweep', () => {
  beforeAll(async () => {
    tenant = await makeTenantWithoutSection(t.deps, { domain: `quiet-${randomUUID()}.sa` });
    await clearMailTo(tenant.gc.email);
    const requester = await addRequester(t.deps, tenant, 'Quiet requester');
    ({ id: requestId } = await createRequest(
      t.deps,
      {
        tenantId: tenant.tenantId,
        userId: requester.id,
        roles: ['requester'],
        permissions: permissionsOf(['requester']),
      },
      {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Quiet',
        description: 'Quiet',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
    ));
    await resetCase();
  });

  // Every test starts open, with nothing fired, sent, or caught, whatever ran before it.
  beforeEach(async () => {
    await closeSuspensions();
    await t.ownerDb
      .updateTable('tenants')
      .set({ ends_on: null, deleted_at: null })
      .where('id', '=', tenant.tenantId)
      .execute();
    await resetCase();
    await clearMailTo(tenant.gc.email);
  });

  const quiet = [
    ['suspended', suspend, resume],
    ['read-only', () => setEnd(riyadhDate(LATER)), () => setEnd(null)],
    ['deleting', () => setEnd(endDateOnDay(riyadhDate(LATER), deletionDay)), () => setEnd(null)],
    [
      'deleted',
      async () => {
        await setEnd(endDateOnDay(riyadhDate(LATER), deletionDay + 1));
        await setDeletedAt(LATER);
      },
      async () => {
        await setDeletedAt(null);
        await setEnd(null);
      },
    ],
  ] as const;

  it.each(quiet)(
    'lists no escalation while %s and fires it once open again',
    async (_, start, end) => {
      await start();
      expect(await listed()).toEqual([]);
      expect(await escalationsOfRequest()).toEqual([]);
      expect(await gcAlerts()).toEqual([]);

      await end();
      const [candidate] = await listed();
      if (!candidate) throw new Error('The request is not listed after the tenant opened');
      expect(candidate.id).toBe(requestId);
      expect((await fireEscalations(getLater(), candidate)).length).toBeGreaterThan(0);
      expect((await gcAlerts()).length).toBeGreaterThan(0);
    },
  );

  it('alerts no one at 70% during a suspension, then alerts the GC once it is resumed', async () => {
    await suspend();
    expect(await listedAt(atRiskPass())).toEqual([]);

    await resume();
    const [candidate] = await listedAt(atRiskPass());
    if (!candidate) throw new Error('The request is not listed after the resume');
    expect(await gcAlerts()).toEqual([]);
    expect(await fireEscalations(atRiskPass(), candidate)).toEqual(['notice_at_risk']);

    expect(await escalationsOfRequest()).toEqual([{ level: 'notice_at_risk' }]);
    expect(await gcAlerts()).toEqual([{ id: expect.any(String), kind: 'notice_at_risk' }]);
    expect(await mailTo(tenant.gc.email)).toEqual([]);
  });

  it('fires nothing when the suspension commits after the listing', async () => {
    const [candidate] = await listed();
    if (!candidate) throw new Error('The request is not listed');
    await suspend();
    expect(await fireEscalations(getLater(), candidate)).toEqual([]);
    expect(await escalationsOfRequest()).toEqual([]);
    expect(await gcAlerts()).toEqual([]);
  });

  it('sends a password reset and a sign-in help email during a suspension and holds request_accepted until resume', async () => {
    await queue('reset_password');
    await queue('account_exists');
    await queue('request_accepted');
    await suspend();

    const due = await dueOfTenant();
    expect(due).toHaveLength(2);
    for (const email of due) expect(await sendOutboxEmail(getLater(), email)).toBe('sent');
    expect(await mailTo(tenant.gc.email)).toHaveLength(2);

    const held = await t.deps.db
      .selectFrom('outbox_emails')
      .select(['template', 'status', 'attempts'])
      .where('tenant_id', '=', tenant.tenantId)
      .where('status', '=', 'pending')
      .execute();
    expect(held).toEqual([{ template: 'request_accepted', status: 'pending', attempts: 0 }]);
    expect(await dueOfTenant()).toEqual([]);

    await resume();
    const after = await dueOfTenant();
    expect(after).toHaveLength(1);
    expect(await sendOutboxEmail(getLater(), after[0] as (typeof after)[number])).toBe('sent');
    expect(await mailTo(tenant.gc.email)).toHaveLength(3);
  });
});
