import { randomUUID } from 'node:crypto';
import type { KyselyPlugin } from 'kysely';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { useLiveDay, useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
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
// Riyadh midnight (UTC+3) opening each day of the window, for an end date (day 1).
const midnightOfDay = (endsOn: string, dayNumber: number) =>
  new Date(Date.parse(`${addDays(endsOn, dayNumber - 1)}T00:00:00+03:00`));
const instants = {
  day21Last: new Date(0),
  day22: new Date(0),
  day25: new Date(0),
  day28Last: new Date(0),
  day29: new Date(0),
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
    day21Last: new Date(midnightOfDay(END, 22).getTime() - 1000),
    day22: midnightOfDay(END, 22),
    day25: midnightOfDay(END, 25),
    day28Last: new Date(midnightOfDay(END, 29).getTime() - 1000),
    day29: midnightOfDay(END, 29),
  });
  await t.deps.db.deleteFrom('contact_outbox_emails').execute();
  await contactsOf([`a-${randomUUID()}@customer.example`]);
  await setEnd(END);
});

describe('deletion reminder', () => {
  it('queues nothing on day 21 and one on day 22, and a second pass queues none', async () => {
    await passAt(instants.day21Last);
    expect(await reminders()).toEqual([]);

    await passAt(instants.day22);
    expect(await reminders()).toEqual([
      expect.objectContaining({ ends_on: END, template: 'tenant_deletion_reminder' }),
    ]);

    await passAt(instants.day22);
    await passAt(instants.day25);
    expect(await reminders()).toHaveLength(1);
    // Asked directly, the second pass writes nothing and says so.
    expect(await queueDeletionReminders({ ...t.deps, now: fixedNow(instants.day25) })).toBe(0);
  });

  it('still queues it when the sweep was down on day 22, through day 28', async () => {
    await passAt(instants.day28Last);
    expect(await reminders()).toHaveLength(1);
  });

  it('queues nothing from day 29, when deletion starts', async () => {
    await passAt(instants.day29);
    expect(await reminders()).toEqual([]);
  });

  it('goes to each current contact, and a contact added later still gets one', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map((n) => `${n}-${randomUUID()}@customer.example`) as [
      string,
      string,
      string,
    ];
    await contactsOf([a, b]);
    await passAt(instants.day22);
    expect((await reminders()).map((r) => r.recipient_email)).toEqual([a, b]);

    await contactsOf([a, b, c]);
    await passAt(instants.day25);
    expect((await reminders()).map((r) => r.recipient_email)).toEqual([a, b, c]);
  });

  it('queues none for a cancelled end, and none for a deleted tenant', async () => {
    await setEnd(null);
    await passAt(instants.day22);
    expect(await reminders()).toEqual([]);

    await setEnd(END);
    await t.deps.db
      .updateTable('tenants')
      .set({ deleted_at: instants.day22 })
      .where('id', '=', tenantId)
      .execute();
    await passAt(instants.day22);
    expect(await reminders()).toEqual([]);
    await t.deps.db
      .updateTable('tenants')
      .set({ deleted_at: null })
      .where('id', '=', tenantId)
      .execute();
  });

  it('gives a new end date after a cancel its own reminder', async () => {
    await passAt(instants.day22);
    await setEnd(null);
    const moved = addDays(END, 12);
    await setEnd(moved);
    await passAt(midnightOfDay(moved, 22));
    expect((await reminders()).map((r) => r.ends_on)).toEqual([END, moved]);
  });

  it('does not stop the contact sender when it fails', async () => {
    const errors: string[] = [];
    const broken = {
      ...t.deps,
      now: fixedNow(instants.day22),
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
    const deps = { ...t.deps, db: t.deps.db.withPlugin(counter), now: fixedNow(instants.day22) };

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
