import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { useLiveDay, useTestDeps } from '../../test/support/deps.ts';
import { clearMailTo, mailTo } from '../../test/support/mailpit.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { dateOfDay, deletionDay, lastReadOnlyDay } from '../../test/support/tenant-lifecycle.ts';
import type { Deps } from '../deps.ts';
import {
  type QueuedContactEmail,
  queueContactEmail,
} from '../notifications/commands/queue-contact-email.ts';
import { queueEmail } from '../notifications/commands/queue-email.ts';
import { CONTACT_TEMPLATES } from '../notifications/core/contact-email-templates.ts';
import { addDays } from '../organization/core/tenant-lifecycle.ts';
import { createMail, type Mail } from '../platform/mail/mail.ts';
import { fixedNow } from '../platform/time/now.ts';
import { createSweep } from './sweep.ts';

/**
 * The end date is the database's own Riyadh date (day 1 by both clocks), so the database never
 * calls the tenant due and the sweep's deletion step leaves it alone (ADR 0016); the app clock is
 * pinned to 09:00Z of that day, and every other date is an offset from it.
 */
const day = useLiveDay(() => t.deps.db);
const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
const TENANT_NAME = `Contact Tenant ${randomUUID()}`;
const logged: { fields: object; message: string }[] = [];
const log = {
  info: () => {},
  warn: () => {},
  error: (fields: object, message: string) => logged.push({ fields, message }),
};

const minutesAfterStart = (minutes: number) =>
  fixedNow(new Date(day.instant.getTime() + minutes * 60_000));

beforeAll(async () => {
  tenant = await makeTenant(t.deps, {
    domain: `sweep-contact-${randomUUID()}.sa`,
    name: TENANT_NAME,
  });
});

beforeEach(async () => {
  logged.length = 0;
  await t.deps.db.deleteFrom('contact_outbox_emails').execute();
  await t.deps.db.deleteFrom('outbox_emails').execute();
  await t.deps.db.deleteFrom('operator_outbox_emails').execute();
  await t.ownerDb
    .updateTable('tenants')
    .set({ ends_on: day.date, deleted_at: null, backups_expire_on: null })
    .where('id', '=', tenant.tenantId)
    .execute();
  await clearMailTo(tenant.gc.email);
});

const unreachableMail = () =>
  createMail({
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: 1,
    MAIL_FROM: 'Watheeq <no-reply@watheeq.test>',
  });

function sweepWith(overrides: Partial<Deps>) {
  return createSweep({ ...t.deps, now: fixedNow(day.instant), ...overrides }, { log });
}

async function newContact() {
  const address = `contact-${randomUUID()}@customer.example`;
  await clearMailTo(address);
  return address;
}

function queue(email: Partial<QueuedContactEmail> & { recipientEmail: string }) {
  return t.deps.db.transaction().execute((tx) =>
    queueContactEmail(
      { db: tx, now: fixedNow(day.instant) },
      {
        tenantId: tenant.tenantId,
        locale: 'en',
        template: 'tenant_export_ready',
        endsOn: day.date,
        ...email,
      },
    ),
  );
}

function contactOutbox() {
  return t.deps.db
    .selectFrom('contact_outbox_emails')
    .select(['status', 'attempts', 'next_attempt_at', 'last_error_code', 'sent_at'])
    .orderBy('id')
    .execute();
}

describe('contact emails', () => {
  it('delivers each notice to its contact in the contact language, naming the tenant and dates', async () => {
    await t.deps.db
      .updateTable('tenants')
      .set({
        ends_on: day.date,
        deleted_at: new Date(`${dateOfDay(day.date, deletionDay)}T07:00:00Z`),
        backups_expire_on: addDays(dateOfDay(day.date, deletionDay), 30),
      })
      .where('id', '=', tenant.tenantId)
      .execute();
    for (const locale of ['en', 'ar'] as const) {
      for (const template of CONTACT_TEMPLATES) {
        const recipientEmail = await newContact();
        await queue({ recipientEmail, locale, template });
        await sweepWith({}).tick();

        const [mail, ...rest] = await mailTo(recipientEmail);
        expect(rest).toEqual([]);
        expect(`${mail?.subject}\n${mail?.text}`).toContain(TENANT_NAME);
        // For an end date of today (day 1): the last read-only day, the deletion day, and the
        // backup expiry 30 days after it.
        const date = {
          tenant_export_ready: dateOfDay(day.date, lastReadOnlyDay),
          tenant_deletion_reminder: dateOfDay(day.date, deletionDay),
          tenant_deletion_certificate: addDays(dateOfDay(day.date, deletionDay), 30),
        }[template];
        expect(mail?.text).toContain(date);
        expect(mail?.text).toMatch(locale === 'ar' ? /[؀-ۿ]/ : /^[^؀-ۿ]+$/);
      }
    }
    expect(await contactOutbox()).toEqual(
      Array(6).fill(expect.objectContaining({ status: 'sent', attempts: 1 })),
    );
  });

  it('is retried after a failure and delivered once the server is back', async () => {
    const recipientEmail = await newContact();
    await queue({ recipientEmail });
    const down = unreachableMail();

    await sweepWith({ mail: down, now: minutesAfterStart(0) }).tick();
    down.close();
    expect(await mailTo(recipientEmail)).toHaveLength(0);
    expect(await contactOutbox()).toEqual([
      expect.objectContaining({
        status: 'pending',
        attempts: 1,
        last_error_code: 'ESOCKET',
        next_attempt_at: minutesAfterStart(1)(),
      }),
    ]);

    await sweepWith({ now: minutesAfterStart(1) }).tick();
    await sweepWith({ now: minutesAfterStart(2) }).tick();

    expect(await mailTo(recipientEmail)).toHaveLength(1);
    expect(await contactOutbox()).toEqual([
      expect.objectContaining({ status: 'sent', attempts: 2, last_error_code: null }),
    ]);
  });

  it('gives up after 8 attempts like the tenant outbox', async () => {
    await queue({ recipientEmail: await newContact() });
    const down = unreachableMail();
    for (let pass = 0; pass < 9; pass++) {
      await sweepWith({ mail: down, now: minutesAfterStart(pass * 1000) }).tick();
    }
    down.close();
    expect(await contactOutbox()).toEqual([
      expect.objectContaining({ status: 'failed', attempts: 8 }),
    ]);
  });

  it('is still delivered after the contact list was replaced, and queues a notice once', async () => {
    const recipientEmail = await newContact();
    await t.deps.db
      .insertInto('customer_contacts')
      .values({
        tenant_id: tenant.tenantId,
        name: 'Gone Soon',
        email: recipientEmail,
        created_at: day.instant,
      })
      .execute();
    expect(await queue({ recipientEmail })).toBe(true);
    expect(await queue({ recipientEmail })).toBe(false);
    await t.deps.db
      .deleteFrom('customer_contacts')
      .where('tenant_id', '=', tenant.tenantId)
      .execute();

    await sweepWith({}).tick();

    expect(await mailTo(recipientEmail)).toHaveLength(1);
  });

  it('is sent while the tenant is read-only, since the notice is for that tenant', async () => {
    await t.ownerDb
      .updateTable('tenants')
      .set({ ends_on: day.date })
      .where('id', '=', tenant.tenantId)
      .execute();
    const recipientEmail = await newContact();
    await queue({ recipientEmail });
    await sweepWith({}).tick();
    expect(await mailTo(recipientEmail)).toHaveLength(1);
  });

  it('marks a certificate of a tenant not yet deleted failed, and still sends the notice after it (guard: the not_deleted check in sendContactEmail)', async () => {
    await t.ownerDb
      .updateTable('tenants')
      .set({ ends_on: day.date })
      .where('id', '=', tenant.tenantId)
      .execute();
    const early = await newContact();
    const notice = await newContact();
    await queue({ recipientEmail: early, template: 'tenant_deletion_certificate' });
    await queue({ recipientEmail: notice });

    await sweepWith({}).tick();
    await sweepWith({}).tick();

    expect(await mailTo(early)).toHaveLength(0);
    expect(await mailTo(notice)).toHaveLength(1);
    expect(await contactOutbox()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'failed', attempts: 0, last_error_code: 'not_deleted' }),
        expect.objectContaining({ status: 'sent', attempts: 1 }),
      ]),
    );
    expect(logged).toEqual([]);
  });

  it('marks a notice failed when its end date was cleared or moved, and sends the one for the current date (guard: the end date check in sendContactEmail)', async () => {
    const setEnd = (endsOn: string | null) =>
      t.ownerDb
        .updateTable('tenants')
        .set({ ends_on: endsOn })
        .where('id', '=', tenant.tenantId)
        .execute();
    const cancelled = await newContact();
    const moved = await newContact();
    const current = await newContact();
    await queue({ recipientEmail: cancelled, template: 'tenant_deletion_reminder' });
    await setEnd(null);
    await sweepWith({}).tick();

    await queue({ recipientEmail: moved, template: 'tenant_deletion_reminder' });
    await setEnd(addDays(day.date, 12));
    await queue({ recipientEmail: current, endsOn: addDays(day.date, 12) });
    await sweepWith({}).tick();

    expect(await mailTo(cancelled)).toHaveLength(0);
    expect(await mailTo(moved)).toHaveLength(0);
    expect(await mailTo(current)).toHaveLength(1);
    const rows = await t.deps.db
      .selectFrom('contact_outbox_emails')
      .select(['recipient_email', 'status', 'attempts', 'last_error_code'])
      .orderBy('id')
      .execute();
    expect(rows).toEqual([
      { recipient_email: cancelled, status: 'failed', attempts: 0, last_error_code: 'end_changed' },
      { recipient_email: moved, status: 'failed', attempts: 0, last_error_code: 'end_changed' },
      { recipient_email: current, status: 'sent', attempts: 1, last_error_code: null },
    ]);
  });

  it('removes sent rows after 30 days in the sweep clean-up, and keeps newer ones (guard: purgeContactEmails in the sweep)', async () => {
    const old = await newContact();
    const recent = await newContact();
    for (const [recipient, days] of [
      [old, 31],
      [recent, 29],
    ] as const) {
      const at = new Date(day.instant.getTime() - days * 24 * 3_600_000);
      await t.deps.db
        .insertInto('contact_outbox_emails')
        .values({
          tenant_id: tenant.tenantId,
          recipient_email: recipient,
          locale: 'en',
          template: 'tenant_export_ready',
          ends_on: day.date,
          status: 'sent',
          attempts: 1,
          next_attempt_at: at,
          sent_at: at,
          created_at: at,
        })
        .execute();
    }

    await sweepWith({}).tick();

    const left = await t.deps.db
      .selectFrom('contact_outbox_emails')
      .select('recipient_email')
      .where('tenant_id', '=', tenant.tenantId)
      .execute();
    expect(left).toEqual([{ recipient_email: recent }]);
  });

  it('shows no request content and no tenant user: the tenant name and dates only (NFR-2)', async () => {
    const recipientEmail = await newContact();
    await queue({ recipientEmail, template: 'tenant_deletion_reminder' });
    await sweepWith({}).tick();
    const [mail] = await mailTo(recipientEmail);
    const shown = `${mail?.subject}\n${mail?.text}`
      .replaceAll(TENANT_NAME, '')
      .replaceAll(dateOfDay(day.date, deletionDay), '');
    expect(shown).not.toMatch(/\d/);
    expect(shown).not.toContain(tenant.gc.email);
    expect(shown).not.toContain('http');
  });
});

describe('the contact outbox is apart from the others', () => {
  it('a throwing contact send does not stop tenant and operator emails, and the reverse', async () => {
    const contact = await newContact();
    await queue({ recipientEmail: contact });
    await t.deps.db.transaction().execute((tx) =>
      queueEmail(
        { db: tx, now: fixedNow(day.instant) },
        {
          tenantId: tenant.tenantId,
          userId: tenant.gc.id,
          template: 'verify_email',
          linkPath: '/verify-email?token=contact-iso',
        },
      ),
    );
    const real = createMail(t.deps.config);
    const failingFor = (address: string): Mail => ({
      close: () => real.close(),
      send: (message) =>
        message.to === address ? Promise.reject(new Error('boom')) : real.send(message),
    });

    await sweepWith({ mail: failingFor(contact) }).tick();
    expect(await mailTo(tenant.gc.email)).toHaveLength(1);
    expect(await mailTo(contact)).toHaveLength(0);
    expect(logged.map((entry) => entry.message)).toEqual(['sweep: sending a contact email failed']);

    await clearMailTo(tenant.gc.email);
    await t.deps.db.deleteFrom('outbox_emails').execute();
    await t.deps.db.transaction().execute((tx) =>
      queueEmail(
        { db: tx, now: fixedNow(day.instant) },
        {
          tenantId: tenant.tenantId,
          userId: tenant.gc.id,
          template: 'verify_email',
          linkPath: '/verify-email?token=contact-iso2',
        },
      ),
    );
    await sweepWith({ mail: failingFor(tenant.gc.email) }).tick();
    real.close();
    expect(await mailTo(contact)).toHaveLength(1);
    expect(await mailTo(tenant.gc.email)).toHaveLength(0);
  });

  describe('when the contact outbox table cannot be read', () => {
    afterAll(async () => {
      await sql`alter table if exists contact_outbox_emails_hidden rename to contact_outbox_emails`.execute(
        t.ownerDb,
      );
    });

    it('tenant emails are still sent', async () => {
      await t.deps.db.transaction().execute((tx) =>
        queueEmail(
          { db: tx, now: fixedNow(day.instant) },
          {
            tenantId: tenant.tenantId,
            userId: tenant.gc.id,
            template: 'verify_email',
            linkPath: '/verify-email?token=contact-broken',
          },
        ),
      );
      await sql`alter table contact_outbox_emails rename to contact_outbox_emails_hidden`.execute(
        t.ownerDb,
      );
      try {
        await sweepWith({}).tick();
      } finally {
        await sql`alter table contact_outbox_emails_hidden rename to contact_outbox_emails`.execute(
          t.ownerDb,
        );
      }
      expect(await mailTo(tenant.gc.email)).toHaveLength(1);
      // The clean-up reads the same table, and its failure is logged without stopping the pass.
      expect(logged.map((entry) => entry.message)).toEqual([
        'sweep: listing due contact emails failed',
        'sweep: a purge failed',
      ]);
    });
  });
});
