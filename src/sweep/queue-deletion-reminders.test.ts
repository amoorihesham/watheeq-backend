import { randomUUID } from 'node:crypto';
import type { KyselyPlugin } from 'kysely';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { useLiveDay, useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import {
  deletionDay,
  lastReadOnlyDay,
  reminderFirstDay,
  startOfDay,
} from '../../test/support/tenant-lifecycle.ts';
import { queueContactEmail } from '../notifications/commands/queue-contact-email.ts';
import { queueDeletionReminders } from '../notifications/commands/queue-deletion-reminders.ts';
import { addDays } from '../organization/core/tenant-lifecycle.ts';
import { replaceCustomerContacts } from '../organization/queries.ts';
import { fixedNow } from '../platform/time/now.ts';
import { createSweep } from './sweep.ts';

/**
 * The end date is the database's own Riyadh date (day 1 by both clocks), so the database never
 * calls the tenant due and the sweep's deletion step leaves it alone (ADR 0016). The app clock is
 * moved to the days of the reminder window, which are offsets from that date.
 */
const day = useLiveDay(() => t.deps.db);
const t = useTestDeps();
const log = { info: () => {}, warn: () => {}, error: () => {} };
const instants = {
  beforeReminder: new Date(0),
  reminderStart: new Date(0),
  reminderLater: new Date(0),
  lastReadOnlyEnd: new Date(0),
  deletionStart: new Date(0),
};
let END = '';

let tenantId: string;
const contactsOf = (addresses: string[]) =>
  replaceCustomerContacts(
    t.deps.db,
    tenantId,
    addresses.map((email, i) => ({ name: `Contact ${i}`, email, locale: 'en' as const })),
    t.deps.now(),
  );

const setEnd = (endsOn: string | null, id = tenantId) =>
  t.ownerDb.updateTable('tenants').set({ ends_on: endsOn }).where('id', '=', id).execute();

async function passAt(at: Date) {
  // The sweep's own pass: the reminder step runs before the contact sender, which marks it sent.
  await createSweep({ ...t.deps, now: fixedNow(at) }, { log }).tick();
}

async function reminders(id = tenantId) {
  return t.deps.db
    .selectFrom('contact_outbox_emails')
    .select(['recipient_email', 'ends_on', 'template'])
    .where('tenant_id', '=', id)
    .where('template', '=', 'tenant_deletion_reminder')
    .orderBy('id')
    .execute();
}

beforeAll(async () => {
  tenantId = (await makeTenant(t.deps, { domain: `reminder-${randomUUID()}.sa` })).tenantId;
});

beforeEach(async () => {
  END = day.date;
  Object.assign(instants, {
    beforeReminder: new Date(startOfDay(END, reminderFirstDay).getTime() - 1000),
    reminderStart: startOfDay(END, reminderFirstDay),
    reminderLater: startOfDay(END, reminderFirstDay + 3),
    lastReadOnlyEnd: new Date(startOfDay(END, lastReadOnlyDay + 1).getTime() - 1000),
    deletionStart: startOfDay(END, deletionDay),
  });
  await t.deps.db.deleteFrom('contact_outbox_emails').execute();
  await contactsOf([`a-${randomUUID()}@customer.example`]);
  await setEnd(END);
});

describe('deletion reminder', () => {
  it("queues nothing before the reminder's first day and one on it, and a second pass queues none", async () => {
    await passAt(instants.beforeReminder);
    expect(await reminders()).toEqual([]);

    await passAt(instants.reminderStart);
    expect(await reminders()).toEqual([
      expect.objectContaining({ ends_on: END, template: 'tenant_deletion_reminder' }),
    ]);

    await passAt(instants.reminderStart);
    await passAt(instants.reminderLater);
    expect(await reminders()).toHaveLength(1);
    // Asked directly, the second pass writes nothing and says so.
    expect(await queueDeletionReminders({ ...t.deps, now: fixedNow(instants.reminderLater) })).toBe(
      0,
    );
  });

  it('still queues it when the sweep was down on the first day, through the last read-only day', async () => {
    await passAt(instants.lastReadOnlyEnd);
    expect(await reminders()).toHaveLength(1);
  });

  it('queues nothing from the deletion day', async () => {
    await passAt(instants.deletionStart);
    expect(await reminders()).toEqual([]);
  });

  it('goes to each current contact, and a contact added later still gets one', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map((n) => `${n}-${randomUUID()}@customer.example`) as [
      string,
      string,
      string,
    ];
    await contactsOf([a, b]);
    await passAt(instants.reminderStart);
    expect((await reminders()).map((r) => r.recipient_email)).toEqual([a, b]);

    await contactsOf([a, b, c]);
    await passAt(instants.reminderLater);
    expect((await reminders()).map((r) => r.recipient_email)).toEqual([a, b, c]);
  });

  it('queues none for a cancelled end, and none for a deleted tenant', async () => {
    await setEnd(null);
    await passAt(instants.reminderStart);
    expect(await reminders()).toEqual([]);

    await setEnd(END);
    await t.deps.db
      .updateTable('tenants')
      .set({ deleted_at: instants.reminderStart })
      .where('id', '=', tenantId)
      .execute();
    await passAt(instants.reminderStart);
    expect(await reminders()).toEqual([]);
    await t.deps.db
      .updateTable('tenants')
      .set({ deleted_at: null })
      .where('id', '=', tenantId)
      .execute();
  });

  it('gives a new end date after a cancel its own reminder', async () => {
    await passAt(instants.reminderStart);
    await setEnd(null);
    const moved = addDays(END, 12);
    await setEnd(moved);
    await passAt(startOfDay(moved, reminderFirstDay));
    expect((await reminders()).map((r) => r.ends_on)).toEqual([END, moved]);
  });

  it('does not stop the contact sender when it fails', async () => {
    const errors: string[] = [];
    const broken = {
      ...t.deps,
      now: fixedNow(instants.reminderStart),
      db: t.deps.db.withPlugin({
        transformQuery: ({ node }) => {
          if (JSON.stringify(node).includes('customer_contacts')) throw new Error('boom');
          return node;
        },
        transformResult: async ({ result }) => result,
      }),
    };
    await t.deps.db.transaction().execute((tx) =>
      queueContactEmail(
        { db: tx, now: t.deps.now },
        {
          tenantId,
          recipientEmail: `x-${randomUUID()}@customer.example`,
          locale: 'en',
          template: 'tenant_export_ready',
          endsOn: END,
        },
      ),
    );
    await createSweep(broken, {
      log: { ...log, error: (_f: object, m: string) => errors.push(m) },
    }).tick();
    // Both queuing steps read the contacts, and each fails on its own.
    expect(errors).toEqual([
      'sweep: queuing export notices failed',
      'sweep: queuing deletion reminders failed',
    ]);
    const rows = await t.deps.db.selectFrom('contact_outbox_emails').select('status').execute();
    expect(rows).toEqual([{ status: 'sent' }]);
  });

  it('reads once per pass, however many tenants are due', async () => {
    let selects = 0;
    const counter: KyselyPlugin = {
      transformQuery: ({ node }) => {
        if (node.kind === 'SelectQueryNode') selects += 1;
        return node;
      },
      transformResult: async ({ result }) => result,
    };
    const deps = {
      ...t.deps,
      db: t.deps.db.withPlugin(counter),
      now: fixedNow(instants.reminderStart),
    };

    await queueDeletionReminders(deps);
    const one = selects;
    for (let i = 0; i < 3; i += 1) {
      const other = (await makeTenant(t.deps, { domain: `reminder-${randomUUID()}.sa` })).tenantId;
      await replaceCustomerContacts(
        t.deps.db,
        other,
        [{ name: 'X', email: `x-${randomUUID()}@customer.example`, locale: 'en' }],
        t.deps.now(),
      );
      await setEnd(END, other);
    }
    selects = 0;
    await queueDeletionReminders(deps);
    expect(selects).toBe(one);
    expect(selects).toBe(1);
  });
});
