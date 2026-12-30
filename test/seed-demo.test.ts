import { describe, expect, it } from 'vitest';
import { removeCalendarDay } from '../src/organization/commands/remove-calendar-day.ts';
import { testActor } from './support/actors.ts';
import { DEMO_TEST_TIMEOUT, runScript } from './support/demo-server.ts';
import { DEMO_INSTANT, useTestDeps } from './support/deps.ts';

/** `pnpm seed:demo` as a real process, with the clock pinned at Sunday 2026-11-08. */
const t = useTestDeps();

const seed = () => runScript(t.url, DEMO_INSTANT.toISOString(), 'seed-demo', []);

const userOf = (email: string) =>
  t.deps.db
    .selectFrom('users')
    .select(['id', 'tenant_id'])
    .where('email', '=', email)
    .executeTakeFirstOrThrow();

const entriesOf = (tenantId: string) =>
  t.deps.db
    .selectFrom('calendar_days')
    .select(['id', 'built_in', 'start_date', 'length_days', 'repeats'])
    .where('tenant_id', '=', tenantId)
    .orderBy('start_date')
    .execute();

const addedEvents = (tenantId: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'target_id'])
    .where('tenant_id', '=', tenantId)
    .where('action', '=', 'calendar_day.added')
    .orderBy('id')
    .execute();

const entry = (builtIn: string, startDate: string, lengthDays: number) => ({
  id: expect.any(String),
  built_in: builtIn,
  start_date: startDate,
  length_days: lengthDays,
  repeats: 'yearly',
});

describe('the demo seed', () => {
  it('picks the five suggestions for Acme, then only a missing one, then nothing', {
    timeout: DEMO_TEST_TIMEOUT,
  }, async () => {
    await seed();

    const admin = await userOf('it@acme.sa');
    const first = await entriesOf(admin.tenant_id);
    expect(first).toEqual([
      entry('ramadan', '2027-02-08', 30),
      entry('founding_day', '2027-02-22', 1),
      entry('eid_al_fitr', '2027-03-09', 4),
      entry('eid_al_adha', '2027-05-16', 4),
      entry('national_day', '2027-09-23', 1),
    ]);
    const firstEvents = await addedEvents(admin.tenant_id);
    expect(firstEvents.map((event) => event.actor_id)).toEqual([
      admin.id,
      admin.id,
      admin.id,
      admin.id,
      admin.id,
    ]);

    const adha = first.find((day) => day.built_in === 'eid_al_adha');
    await removeCalendarDay(t.deps, testActor(admin.tenant_id, admin.id, ['it_admin']), {
      dayId: adha?.id ?? '',
    });
    await seed();

    const second = await entriesOf(admin.tenant_id);
    expect(second).toEqual([
      first[0],
      first[1],
      first[2],
      entry('eid_al_adha', '2027-05-16', 4),
      first[4],
    ]);
    const secondEvents = await addedEvents(admin.tenant_id);
    expect(secondEvents).toEqual([
      ...firstEvents,
      { actor_id: admin.id, target_id: second[3]?.id },
    ]);

    const output = await seed();

    expect(output).toContain('nothing changed');
    expect(await entriesOf(admin.tenant_id)).toEqual(second);
    expect(await addedEvents(admin.tenant_id)).toEqual(secondEvents);
  });
});
