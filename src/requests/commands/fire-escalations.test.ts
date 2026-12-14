import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { submitRequest } from '../../../test/support/requests.ts';
import {
  type ApprovalFixture,
  makeApprovalFixture,
} from '../../../test/support/section-approval.ts';
import { makeTenantWithoutSection } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { dueEscalations, type EscalationLevel } from '../core/escalation-rule.ts';
import { acceptRequest } from './accept-request.ts';
import { fireEscalations, listEscalationCandidates } from './fire-escalations.ts';
import { reassignRequest } from './reassign-request.ts';
import { withdrawRequest } from './withdraw-request.ts';

const t = useTestDeps();

let acme: Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let gc: Actor;

const MINUTE = 60_000;
const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});
const depsAt = (at: Date) => ({ ...t.deps, now: fixedNow(at) });
const shift = (at: Date, minutes: number) => new Date(at.getTime() + minutes * MINUTE);

beforeAll(async () => {
  acme = await makeTenantWithoutSection(t.deps);
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
});

let requesters = 0;

/** A new request waiting for triage, submitted at the demo instant by a new requester. */
async function submit() {
  requesters++;
  return submitRequest(t.deps, acme, `Requester${requesters}`);
}

/** A new request accepted at the demo instant, handled by `handlerId`. */
async function open(handlerId = acme.handlerOne.id) {
  const request = await submit();
  await acceptRequest(t.deps, gc, request.id, { handlerId });
  return request;
}

const noLog = { error: () => {} };

/** This request as the sweep lists it at `at`. */
async function candidateAt(id: string, at: Date) {
  const candidates = await listEscalationCandidates(depsAt(at), noLog);
  const candidate = candidates.find((c) => c.id === id);
  if (!candidate) throw new Error(`Request ${id} is not listed`);
  return candidate;
}

/**
 * The instant the request's next unfired level becomes due, as the rule (T3) computes it. The
 * rule's table proves the instant; these tests prove that a pass fires at it, once.
 */
async function nextDueAt(id: string, at: Date) {
  const candidate = await candidateAt(id, at);
  const { nextDueAt } = dueEscalations({ ...candidate, gcId: acme.gc.id, now: at });
  if (!nextDueAt) throw new Error(`Request ${id} has no next level`);
  return nextDueAt;
}

/** One sweep pass at `at`, limited to this request so other tests' requests stay out of it. */
async function passAt(id: string, at: Date) {
  return fireEscalations(depsAt(at), await candidateAt(id, at));
}

const notificationsOf = (id: string) =>
  t.deps.db
    .selectFrom('notifications')
    .select(['user_id', 'kind', 'created_at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .orderBy('created_at')
    .orderBy('kind')
    .execute()
    .then((rows) => rows.filter((row) => row.kind !== 'assigned'));

const emailsOf = (id: string) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select(['user_id', 'template', 'link_path'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .where('template', 'in', ['sla_breached', 'sla_breached_escalated', 'notice_breached'])
    .orderBy('created_at')
    .orderBy('template')
    .execute();

const levelsOf = (id: string) =>
  t.deps.db
    .selectFrom('escalations')
    .select('level')
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .orderBy('level')
    .execute()
    .then((rows) => rows.map((row) => row.level));

/** Fires nothing one minute before the next level's instant, and exactly `level` one after (NFR-8). */
async function expectFiresAtThreshold(id: string, from: Date, level: EscalationLevel) {
  const due = await nextDueAt(id, from);
  expect(await passAt(id, shift(due, -1))).toEqual([]);
  expect(await passAt(id, shift(due, 1))).toEqual([level]);
  return due;
}

describe('fireEscalations', () => {
  it('alerts the GC twice during triage: at 70% in-app, at notice breach in-app and by email', async () => {
    const { id } = await submit();

    const atRisk = await expectFiresAtThreshold(id, DEMO_INSTANT, 'notice_at_risk');
    await expectFiresAtThreshold(id, atRisk, 'notice_breached');

    expect(await notificationsOf(id)).toMatchObject([
      { user_id: acme.gc.id, kind: 'notice_at_risk' },
      { user_id: acme.gc.id, kind: 'notice_breached' },
    ]);
    expect(await emailsOf(id)).toEqual([
      { user_id: acme.gc.id, template: 'notice_breached', link_path: `/requests/${id}` },
    ]);
  });

  it('alerts the handler at 70%, the GC at breach, and the GC again one working day later', async () => {
    const { id } = await open();

    const atRisk = await expectFiresAtThreshold(id, DEMO_INSTANT, 'sla_at_risk');
    const breach = await expectFiresAtThreshold(id, atRisk, 'sla_breached');
    await expectFiresAtThreshold(id, breach, 'sla_breached_escalated');

    expect(await notificationsOf(id)).toMatchObject([
      { user_id: acme.handlerOne.id, kind: 'sla_at_risk' },
      { user_id: acme.gc.id, kind: 'sla_breached' },
      { user_id: acme.gc.id, kind: 'sla_breached_escalated' },
    ]);
    expect(await emailsOf(id)).toEqual([
      { user_id: acme.gc.id, template: 'sla_breached', link_path: `/requests/${id}` },
      { user_id: acme.gc.id, template: 'sla_breached_escalated', link_path: `/requests/${id}` },
    ]);
  });

  it('fires at 70% of the SLA counted in working time, with a pause taken out (NFR-8)', async () => {
    // Hand-computed, independent of the rule. Legal opinion, normal: 10 working days; the default
    // calendar works Sunday to Thursday, 08:00 to 17:00 Riyadh (UTC+3), so a day is 540 minutes
    // and the SLA is 5400. 70% is 3780 counted minutes. Accepted Sunday 2026-11-08 10:00.
    // Paused Monday 2026-11-09 12:00 to Tuesday 2026-11-10 09:00: that takes out 300 minutes
    // (Mon 12:00 to 17:00) and 60 (Tue 08:00 to 09:00) = 360 counted minutes.
    // Without the pause 3780 is reached at Tuesday 2026-11-17 10:00: Sun 10:00 to 17:00 is 420,
    // Mon to Thu 2160 (2580), Sun and Mon 1080 (3660), Tue 08:00 to 10:00 is 120 (3780).
    // With it the point moves 360 working minutes on: Tuesday 2026-11-17 16:00 Riyadh = 13:00 UTC.
    const { id } = await open();
    await t.deps.db
      .insertInto('clock_pauses')
      .values({
        tenant_id: acme.tenantId,
        request_id: id,
        kind: 'court',
        started_at: new Date('2026-11-09T09:00:00Z'),
        ended_at: new Date('2026-11-10T06:00:00Z'),
        next_hearing_date: '2026-11-30',
        question_message_id: null,
      })
      .execute();
    const sla = await t.deps.db
      .selectFrom('requests')
      .select('sla_minutes')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(sla.sla_minutes).toBe(5400);
    const at = new Date('2026-11-17T13:00:00Z');

    expect(await passAt(id, shift(at, -1))).toEqual([]);
    expect(await passAt(id, shift(at, 1))).toEqual(['sla_at_risk']);
  });

  it('skips a tenant with no GC, logging it once, and still lists the other tenants', async () => {
    const orphan = await makeTenantWithoutSection(t.deps);
    await submitRequest(t.deps, orphan, 'Huda');
    await submitRequest(t.deps, orphan, 'Dalal');
    const { id } = await submit();
    await t.deps.db
      .deleteFrom('role_grants')
      .where('tenant_id', '=', orphan.tenantId)
      .where('role', '=', 'gc')
      .execute();
    const errors: { fields: object; message: string }[] = [];

    const candidates = await listEscalationCandidates(depsAt(DEMO_INSTANT), {
      error: (fields, message) => errors.push({ fields, message }),
    });

    expect(candidates.filter((c) => c.tenantId === orphan.tenantId)).toEqual([]);
    expect(candidates.map((c) => c.id)).toContain(id);
    expect(errors).toEqual([
      {
        fields: { tenantId: orphan.tenantId, requests: 2 },
        message: 'sweep: tenant has no GC, its requests are skipped',
      },
    ]);
  });

  it('skips a tenant whose calendar cannot be read, logging it, and still lists the other tenants (NFR-8)', async () => {
    const broken = await makeTenantWithoutSection(t.deps);
    await submitRequest(t.deps, broken, 'Mona');
    const { id } = await submit();
    // A real defect: the tenant's calendar row is gone, so reading it throws.
    await t.deps.db.deleteFrom('calendar_days').where('tenant_id', '=', broken.tenantId).execute();
    await t.deps.db
      .deleteFrom('working_calendars')
      .where('tenant_id', '=', broken.tenantId)
      .execute();
    const errors: { fields: object; message: string }[] = [];

    const candidates = await listEscalationCandidates(depsAt(DEMO_INSTANT), {
      error: (fields, message) => errors.push({ fields, message }),
    });

    expect(candidates.filter((c) => c.tenantId === broken.tenantId)).toEqual([]);
    expect(candidates.map((c) => c.id)).toContain(id);
    // Other tests' tenants share this database, so only this tenant's log lines are checked.
    expect(errors.filter((e) => JSON.stringify(e.fields).includes(broken.tenantId))).toMatchObject([
      {
        fields: { tenantId: broken.tenantId },
        message: 'sweep: tenant could not be read, its requests are skipped',
      },
    ]);
  });

  it('fires each passed level once, in order, when a pass comes late (the server was down)', async () => {
    const { id } = await open();
    // Past the 70% instant, the rule's next instant is the breach.
    const breach = await nextDueAt(id, shift(await nextDueAt(id, DEMO_INSTANT), 1));

    expect(await passAt(id, shift(breach, 1))).toEqual(['sla_at_risk', 'sla_breached']);
  });

  it('fires nothing on a second pass', async () => {
    const { id } = await open();
    const due = await nextDueAt(id, DEMO_INSTANT);
    const at = shift(due, 1);

    expect(await passAt(id, at)).toEqual(['sla_at_risk']);
    expect(await passAt(id, at)).toEqual([]);

    expect(await notificationsOf(id)).toHaveLength(1);
    expect(await levelsOf(id)).toEqual(['sla_at_risk']);
  });

  it('notifies nobody for a level an earlier pass fired, even from a stale listing', async () => {
    // Guards this command's ON CONFLICT DO NOTHING: both calls carry the same listing, taken
    // before either fired, so the listed `firedLevels` is empty for both. Only the receipt
    // (the insert's result) can tell the second call the level is taken.
    const { id } = await open();
    const at = shift(await nextDueAt(id, DEMO_INSTANT), 1);
    const listed = await candidateAt(id, at);

    expect(await fireEscalations(depsAt(at), listed)).toEqual(['sla_at_risk']);
    expect(await fireEscalations(depsAt(at), listed)).toEqual([]);

    expect(await notificationsOf(id)).toHaveLength(1);
  });

  it('fires nothing for a request withdrawn between the listing and the lock', async () => {
    // Guards this command's own row lock: the withdraw is queued first behind a held lock, the
    // pass second. Without the pass's FOR UPDATE the pass reads the request (still open, as
    // committed before the withdraw) and goes on to insert the level. That insert's foreign-key
    // check takes FOR KEY SHARE on the request row, so it waits for the withdraw, then writes
    // with the open state it read earlier: the level and the alert land on a withdrawn request.
    const { id, requester } = await submit();
    const at = shift(await nextDueAt(id, DEMO_INSTANT), 1);
    const listed = await candidateAt(id, at);
    const sara = actorOf(acme.tenantId, requester.id, ['requester']);

    const gate = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('requests')
        .select('id')
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', id)
        .forUpdate()
        .execute(),
    );
    const withdrawing = withdrawRequest(depsAt(at), sara, id);
    await waitForLockWaiters(t.deps.db, 1);
    const firing = fireEscalations(depsAt(at), listed);
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;
    await withdrawing;

    expect(await firing).toEqual([]);
    expect(await levelsOf(id)).toEqual([]);
    expect(await notificationsOf(id)).toEqual([]);
  });

  it('rolls the level back when a later write fails, so the next pass fires it', async () => {
    const { id } = await open();
    const at = shift(await nextDueAt(id, DEMO_INSTANT), 1);

    // The notification is written after the level. A trigger on this test file's own database
    // refuses it, so the level must roll back with it, or the next pass would skip the alert.
    await sql`
      create function fail_notification() returns trigger language plpgsql as
      $$ begin raise exception 'notification refused for the test'; end $$
    `.execute(t.deps.db);
    await sql`
      create trigger fail_notification before insert on notifications
      for each row execute function fail_notification()
    `.execute(t.deps.db);
    try {
      await expect(passAt(id, at)).rejects.toThrow('notification refused for the test');
    } finally {
      await sql`drop trigger fail_notification on notifications`.execute(t.deps.db);
      await sql`drop function fail_notification()`.execute(t.deps.db);
    }
    expect(await levelsOf(id)).toEqual([]);

    expect(await passAt(id, shift(at, 1))).toEqual(['sla_at_risk']);
    expect(await notificationsOf(id)).toMatchObject([
      { user_id: acme.handlerOne.id, kind: 'sla_at_risk' },
    ]);
  });

  it("records the GC's own breach without alerting anyone (FR-6.7)", async () => {
    const { id } = await open(acme.gc.id);
    const atRisk = await expectFiresAtThreshold(id, DEMO_INSTANT, 'sla_at_risk');
    await expectFiresAtThreshold(id, atRisk, 'sla_breached');

    expect(await levelsOf(id)).toEqual(['sla_at_risk', 'sla_breached']);
    // The GC hears of the 70% point as handler; nobody hears of the breach.
    expect(await notificationsOf(id)).toMatchObject([{ user_id: acme.gc.id, kind: 'sla_at_risk' }]);
    expect(await emailsOf(id)).toEqual([]);
  });
});

describe('reassignRequest past 70% (FR-6.6)', () => {
  const to = (userId: string) => ({ handlerId: userId });
  const levelAlerts = async (id: string) =>
    (await notificationsOf(id)).filter((row) => row.kind !== 'unassigned');

  it('alerts the new handler once one minute past 70%, and a following sweep pass adds nothing', async () => {
    const { id } = await open();
    const atRisk = await nextDueAt(id, DEMO_INSTANT);
    const at = shift(atRisk, 1);

    await reassignRequest(depsAt(at), gc, id, to(acme.handlerTwo.id));

    expect(await levelAlerts(id)).toMatchObject([
      { user_id: acme.handlerTwo.id, kind: 'sla_at_risk' },
    ]);
    expect(await levelsOf(id)).toEqual(['sla_at_risk']);
    expect(await passAt(id, shift(at, 1))).toEqual([]);
    expect(await levelAlerts(id)).toHaveLength(1);
  });

  it('alerts nobody one minute before 70%', async () => {
    const { id } = await open();
    const atRisk = await nextDueAt(id, DEMO_INSTANT);

    await reassignRequest(depsAt(shift(atRisk, -1)), gc, id, to(acme.handlerTwo.id));

    expect(await levelAlerts(id)).toEqual([]);
    expect(await levelsOf(id)).toEqual([]);
  });

  /** A court wait that began at `startedAt` and has not ended, so the clock stays where it was. */
  const pauseFrom = (id: string, startedAt: Date) =>
    t.deps.db
      .insertInto('clock_pauses')
      .values({
        tenant_id: acme.tenantId,
        request_id: id,
        kind: 'court',
        started_at: startedAt,
        ended_at: null,
        next_hearing_date: '2026-12-30',
        question_message_id: null,
      })
      .execute();

  it('alerts the new handler once for a request paused after it passed 70%', async () => {
    const { id } = await open();
    const atRisk = await nextDueAt(id, DEMO_INSTANT);
    await pauseFrom(id, shift(atRisk, 1));

    await reassignRequest(depsAt(shift(atRisk, 10)), gc, id, to(acme.handlerTwo.id));

    expect(await levelAlerts(id)).toMatchObject([
      { user_id: acme.handlerTwo.id, kind: 'sla_at_risk' },
    ]);
    expect(await levelAlerts(id)).toHaveLength(1);
  });

  it('alerts nobody for a request paused before it reached 70%, however long ago', async () => {
    const { id } = await open();
    const atRisk = await nextDueAt(id, DEMO_INSTANT);
    await pauseFrom(id, shift(atRisk, -1));

    await reassignRequest(depsAt(shift(atRisk, 10)), gc, id, to(acme.handlerTwo.id));

    expect(await levelAlerts(id)).toEqual([]);
    expect(await levelsOf(id)).toEqual([]);
  });

  it('alerts nobody at 50%, and the sweep still alerts the new handler at 70%', async () => {
    const { id } = await open();
    const atRisk = await nextDueAt(id, DEMO_INSTANT);

    await reassignRequest(depsAt(DEMO_INSTANT), gc, id, to(acme.handlerTwo.id));
    expect(await levelAlerts(id)).toEqual([]);
    expect(await levelsOf(id)).toEqual([]);

    expect(await passAt(id, shift(atRisk, 1))).toEqual(['sla_at_risk']);
    expect(await levelAlerts(id)).toMatchObject([
      { user_id: acme.handlerTwo.id, kind: 'sla_at_risk' },
    ]);
  });

  it('sends no breach alert again after a breach, and alerts the new handler once', async () => {
    const { id } = await open();
    const atRisk = await nextDueAt(id, DEMO_INSTANT);
    const breach = await nextDueAt(id, shift(atRisk, 1));
    const at = shift(breach, 1);
    await passAt(id, at);
    expect(await levelsOf(id)).toEqual(['sla_at_risk', 'sla_breached']);
    const before = await notificationsOf(id);

    await reassignRequest(depsAt(at), gc, id, to(acme.handlerTwo.id));

    // The new handler gets the person-level alert even though the old handler already got one;
    // the receipt row stays single and no breach alert is repeated.
    const after = await notificationsOf(id);
    expect(after.filter((row) => row.kind === 'sla_breached')).toHaveLength(1);
    expect(after.filter((row) => row.kind === 'sla_at_risk')).toMatchObject([
      { user_id: acme.handlerOne.id },
      { user_id: acme.handlerTwo.id },
    ]);
    expect(after).toHaveLength(before.length + 2);
    expect(await levelsOf(id)).toEqual(['sla_at_risk', 'sla_breached']);
    expect(await passAt(id, shift(at, 1))).toEqual([]);
    expect(await emailsOf(id)).toHaveLength(1);
  });

  /** Holds the row, queues `first` then `second` behind it in that order, and releases. */
  async function raceInOrder(
    id: string,
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ) {
    const gate = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('requests')
        .select('id')
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', id)
        .forUpdate()
        .execute(),
    );
    const one = first();
    await waitForLockWaiters(t.deps.db, 1);
    const two = second();
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;
    await Promise.all([one, two]);
  }

  it('gives one receipt and one alert to the new handler when the sweep wins the race', async () => {
    // Guards reassign's own insert: the pass writes the receipt first, so reassign's insert hits
    // a row that exists. Without ON CONFLICT DO NOTHING it fails on the primary key.
    const { id } = await open();
    const at = shift(await nextDueAt(id, DEMO_INSTANT), 1);
    const listed = await candidateAt(id, at);

    await raceInOrder(
      id,
      () => fireEscalations(depsAt(at), listed),
      () => reassignRequest(depsAt(at), gc, id, to(acme.handlerTwo.id)),
    );

    expect(await levelsOf(id)).toEqual(['sla_at_risk']);
    expect(await levelAlerts(id)).toMatchObject([
      { user_id: acme.handlerOne.id, kind: 'sla_at_risk' },
      { user_id: acme.handlerTwo.id, kind: 'sla_at_risk' },
    ]);
  });

  it('gives one receipt and one alert to the new handler when reassign wins the race', async () => {
    // The pass carries a listing taken before the reassign, so only its own insert result stops
    // it from alerting the old handler about a level reassign already recorded.
    const { id } = await open();
    const at = shift(await nextDueAt(id, DEMO_INSTANT), 1);
    const listed = await candidateAt(id, at);

    await raceInOrder(
      id,
      () => reassignRequest(depsAt(at), gc, id, to(acme.handlerTwo.id)),
      () => fireEscalations(depsAt(at), listed),
    );

    expect(await levelsOf(id)).toEqual(['sla_at_risk']);
    expect(await levelAlerts(id)).toMatchObject([
      { user_id: acme.handlerTwo.id, kind: 'sla_at_risk' },
    ]);
    expect(await levelAlerts(id)).toHaveLength(1);
  });
});

describe('fireEscalations by stamped section (FR-6.2, FR-6.8)', () => {
  let f: ApprovalFixture;
  beforeAll(async () => {
    f = await makeApprovalFixture(t.deps);
  });

  /** A pass long after every level is due, so all three levels of the request fire in one go. */
  async function fireAll(id: string) {
    const at = shift(DEMO_INSTANT, 90 * 24 * 60);
    const candidate = (await listEscalationCandidates(depsAt(at), noLog)).find((c) => c.id === id);
    if (!candidate) throw new Error(`Request ${id} is not listed`);
    return fireEscalations(depsAt(at), candidate);
  }

  const alerts = (tenantId: string, id: string) =>
    Promise.all([
      t.deps.db
        .selectFrom('notifications')
        .select(['user_id', 'kind'])
        .where('tenant_id', '=', tenantId)
        .where('request_id', '=', id)
        .where('kind', 'in', ['sla_breached', 'sla_breached_escalated'])
        .orderBy('kind')
        .execute(),
      t.deps.db
        .selectFrom('outbox_emails')
        .select(['user_id', 'template', 'link_path'])
        .where('tenant_id', '=', tenantId)
        .where('request_id', '=', id)
        .where('template', 'in', ['sla_breached', 'sla_breached_escalated'])
        .orderBy('template')
        .execute(),
    ]);

  it('alerts the section manager at breach in-app and by email, and the GC one day later', async () => {
    const id = await f.openAt('contract_review', 'negotiation', f.omar);

    expect(await fireAll(id)).toEqual(['sla_at_risk', 'sla_breached', 'sla_breached_escalated']);

    expect(await alerts(f.tenantId, id)).toEqual([
      [
        { user_id: f.mona.userId, kind: 'sla_breached' },
        { user_id: f.gc.userId, kind: 'sla_breached_escalated' },
      ],
      [
        { user_id: f.mona.userId, template: 'sla_breached', link_path: `/requests/${id}` },
        { user_id: f.gc.userId, template: 'sla_breached_escalated', link_path: `/requests/${id}` },
      ],
    ]);
  });

  it('alerts the GC at breach on an investigation, though its handler sits in a section', async () => {
    const id = await f.openAt('investigation', 'report', f.omar);

    await fireAll(id);

    const [notifications] = await alerts(f.tenantId, id);
    expect(notifications).toEqual([
      { user_id: f.gc.userId, kind: 'sla_breached' },
      { user_id: f.gc.userId, kind: 'sla_breached_escalated' },
    ]);
  });

  it('alerts the GC when the manager handles the request, and when the section has no manager', async () => {
    const own = await f.openAt('contract_review', 'negotiation', f.mona);
    await fireAll(own);
    expect((await alerts(f.tenantId, own))[0][0]).toEqual({
      user_id: f.gc.userId,
      kind: 'sla_breached',
    });

    const request = await f.openAt('contract_review', 'negotiation', f.omar);
    await t.deps.db
      .deleteFrom('section_members')
      .where('tenant_id', '=', f.tenantId)
      .where('user_id', '=', f.mona.userId)
      .execute();
    await fireAll(request);
    expect((await alerts(f.tenantId, request))[0][0]).toEqual({
      user_id: f.gc.userId,
      kind: 'sla_breached',
    });
  });

  it('reads the manager as it is when the level fires, not as listed', async () => {
    const id = await f.openAt('contract_review', 'negotiation', f.ivan);
    const at = shift(DEMO_INSTANT, 90 * 24 * 60);
    const listed = (await listEscalationCandidates(depsAt(at), noLog)).find((c) => c.id === id);
    if (!listed) throw new Error('not listed');
    expect(listed.sectionManagerId).toBe(f.lina.userId);
    await t.deps.db
      .updateTable('section_members')
      .set({ user_id: f.nadia.userId })
      .where('tenant_id', '=', f.tenantId)
      .where('user_id', '=', f.lina.userId)
      .execute();

    await fireEscalations(depsAt(at), listed);

    expect((await alerts(f.tenantId, id))[0][0]).toEqual({
      user_id: f.nadia.userId,
      kind: 'sla_breached',
    });
  });

  it('still alerts the GC in a tenant with no sections', async () => {
    const id = (await open()).id;

    await fireAll(id);

    expect((await alerts(acme.tenantId, id))[0]).toEqual([
      { user_id: acme.gc.id, kind: 'sla_breached' },
      { user_id: acme.gc.id, kind: 'sla_breached_escalated' },
    ]);
  });
});
