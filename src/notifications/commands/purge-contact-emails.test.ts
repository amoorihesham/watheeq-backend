import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { makeBareTenant } from '../../../test/support/tenant.ts';
import { CONTACT_TEMPLATES } from '../core/contact-email-templates.ts';
import { purgeContactEmails } from './purge-contact-emails.ts';

const t = useTestDeps();
const DAY = 24 * 3_600_000;
const ago = (ms: number) => new Date(DEMO_INSTANT.getTime() - ms);

describe('purgeContactEmails', () => {
  it('removes sent and failed rows 30 days after sent_at or the last attempt, for every template, and keeps the rest (guard: the cutoff in deleteOldContactEmails)', async () => {
    const { tenantId } = await makeBareTenant(t.deps);
    const addresses: Record<string, string> = {};
    let n = 0;
    async function row(
      name: string,
      status: 'pending' | 'sent' | 'failed',
      ageMs: number,
      template: string = 'tenant_export_ready',
    ) {
      const recipient = `purge-${n++}-${randomUUID()}@customer.example`;
      addresses[name] = recipient;
      await t.deps.db
        .insertInto('contact_outbox_emails')
        .values({
          tenant_id: tenantId,
          recipient_email: recipient,
          locale: 'en',
          template,
          ends_on: '2026-11-08',
          status,
          attempts: status === 'pending' ? 0 : 1,
          next_attempt_at: ago(ageMs),
          sent_at: status === 'sent' ? ago(ageMs) : null,
          created_at: ago(ageMs + DAY),
        })
        .execute();
    }
    await row('sentOld', 'sent', 31 * DAY);
    await row('sentNew', 'sent', 29 * DAY);
    await row('failedOld', 'failed', 31 * DAY);
    await row('failedNew', 'failed', 29 * DAY);
    await row('pendingOld', 'pending', 60 * DAY);
    for (const template of CONTACT_TEMPLATES) {
      await row(`old:${template}`, 'sent', 40 * DAY, template);
    }

    await purgeContactEmails(t.deps);

    const left = (
      await t.deps.db
        .selectFrom('contact_outbox_emails')
        .select('recipient_email')
        .where('tenant_id', '=', tenantId)
        .execute()
    ).map((r) => r.recipient_email);
    expect(left.sort()).toEqual(
      [addresses.sentNew, addresses.failedNew, addresses.pendingOld].sort(),
    );
  });
});
