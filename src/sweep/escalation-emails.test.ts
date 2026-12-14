import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { clearMailTo, mailTo } from '../../test/support/mailpit.ts';
import { addRequester, makeTenantWithoutSection } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf } from '../core/permissions.ts';
import { sendOutboxEmail } from '../notifications/commands/send-outbox-email.ts';
import { fixedNow } from '../platform/time/now.ts';
import { acceptRequest } from '../requests/commands/accept-request.ts';
import { createRequest } from '../requests/commands/create-request.ts';
import {
  fireEscalations,
  listEscalationCandidates,
} from '../requests/commands/fire-escalations.ts';

const t = useTestDeps();

/** Values that appear nowhere in the fixed email text, so finding one means data leaked (NFR-2). */
const NAME = 'Zxqvbrunhilde';
const SUBJECT = 'Qzjw-subject-ledger-7731';
const DESCRIPTION = 'Qzjw-description-pledge-9154';
const HANDLER_NAME = 'Qxzhandlerwilhelmina';
const GC_NAME = 'Qxzgcbrunhilde';

const A_MONTH_LATER = new Date(DEMO_INSTANT.getTime() + 30 * 24 * 60 * 60_000);

async function loggedRequest(
  tenant: Awaited<ReturnType<typeof makeTenantWithoutSection>>,
  accept: boolean,
) {
  const requester = await addRequester(t.deps, tenant, NAME + randomUUID().slice(0, 8));
  const { id, reference } = await createRequest(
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
      subject: SUBJECT,
      description: DESCRIPTION,
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    },
  );
  if (accept) {
    const gc: Actor = {
      tenantId: tenant.tenantId,
      userId: tenant.gc.id,
      roles: ['gc'],
      permissions: permissionsOf(['gc']),
    };
    await acceptRequest(t.deps, gc, id, { handlerId: tenant.handlerOne.id });
  }
  return { id, reference, requester };
}

/** Fires every level the request owes a month on, as a pass after a long outage would. */
async function fireLate(id: string, gcId: string) {
  const deps = { ...t.deps, now: fixedNow(A_MONTH_LATER) };
  const candidates = await listEscalationCandidates(deps, { error: () => {} });
  const candidate = candidates.find((c) => c.id === id);
  if (!candidate) throw new Error(`Request ${id} is not listed`);
  expect(candidate.gcId).toBe(gcId);
  await fireEscalations(deps, candidate);
}

describe.each([
  ['ar', /[؀-ۿ]/],
  ['en', /^[^؀-ۿ]*$/],
] as const)('escalation emails in %s', (locale, script) => {
  let tenant: Awaited<ReturnType<typeof makeTenantWithoutSection>>;

  beforeAll(async () => {
    tenant = await makeTenantWithoutSection(t.deps, { domain: `esc-${locale}-${randomUUID()}.sa` });
    await t.deps.db.updateTable('users').set({ locale }).where('id', '=', tenant.gc.id).execute();
    // Planted names, so an email that carried the handler's or the GC's name would show it.
    await t.deps.db
      .updateTable('users')
      .set({ name: HANDLER_NAME })
      .where('id', '=', tenant.handlerOne.id)
      .execute();
    await t.deps.db
      .updateTable('users')
      .set({ name: GC_NAME })
      .where('id', '=', tenant.gc.id)
      .execute();
    await clearMailTo(tenant.gc.email);
  });

  it('sends notice_breached, sla_breached, and sla_breached_escalated to the GC with the reference, one request link, and no request data', async () => {
    const waiting = await loggedRequest(tenant, false);
    const open = await loggedRequest(tenant, true);
    await fireLate(waiting.id, tenant.gc.id);
    await fireLate(open.id, tenant.gc.id);

    // The sender the sweep calls for each due email, at the instant the emails were queued. The
    // whole sweep is not ticked here: a tick a month on would also fire every other test file's
    // requests, which share this database.
    const queued = await t.deps.db
      .selectFrom('outbox_emails')
      .select('id')
      .where('tenant_id', '=', tenant.tenantId)
      .where('status', '=', 'pending')
      .where('user_id', '=', tenant.gc.id)
      .execute();
    expect(queued).toHaveLength(3);
    for (const { id } of queued) {
      const outcome = await sendOutboxEmail(
        { ...t.deps, now: fixedNow(A_MONTH_LATER) },
        { tenantId: tenant.tenantId, id },
      );
      expect(outcome).toBe('sent');
    }

    const mail = await mailTo(tenant.gc.email);
    const linkOf = (id: string) => `http://localhost:5173/requests/${id}`;
    const of = (id: string) => mail.filter((m) => m.text.includes(linkOf(id)));
    // One email per level: one for the waiting request, two for the accepted one.
    expect(of(waiting.id)).toHaveLength(1);
    expect(of(open.id)).toHaveLength(2);
    expect(mail).toHaveLength(3);

    for (const email of mail) {
      const request = email.text.includes(linkOf(waiting.id)) ? waiting : open;
      expect(email.subject).toContain(request.reference);
      expect(email.text).toContain(request.reference);
      expect(email.text.match(/https?:\/\/\S+/g)).toEqual([linkOf(request.id)]);
      expect(script.test(email.text)).toBe(true);
      const everything = `${email.subject}\n${email.text}`;
      const secrets = {
        NAME,
        SUBJECT,
        DESCRIPTION,
        HANDLER_NAME,
        GC_NAME,
        requesterEmail: waiting.requester.email,
        handlerEmail: tenant.handlerOne.email,
      };
      for (const [label, secret] of Object.entries(secrets)) {
        expect(everything.includes(secret), `${label} leaked into the email`).toBe(false);
      }
    }
    // The two emails of the accepted request are different events.
    expect(new Set(of(open.id).map((m) => m.subject)).size).toBe(2);
  });
});
