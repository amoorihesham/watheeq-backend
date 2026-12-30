import { describe, expect, it } from 'vitest';
import type { Actor } from '../src/core/actor.ts';
import { periodsTouching } from '../src/core/calendar/calendar-day.ts';
import { type DeadlineCase, nfr7Cases } from '../src/core/clock-engine/nfr7-cases.ts';
import { permissionsOf, type Role } from '../src/core/permissions.ts';
import { addCalendarDay } from '../src/organization/commands/add-calendar-day.ts';
import { getWorkingCalendar } from '../src/organization/working-calendar.ts';
import { fixedNow } from '../src/platform/time/now.ts';
import { acceptRequest } from '../src/requests/commands/accept-request.ts';
import { createRequest } from '../src/requests/commands/create-request.ts';
import { editRequestInTriage } from '../src/requests/commands/edit-request-in-triage.ts';
import { endCourtWait } from '../src/requests/commands/end-court-wait.ts';
import { postMessage } from '../src/requests/commands/post-message.ts';
import { startCourtWait } from '../src/requests/commands/start-court-wait.ts';
import { riyadhToday } from '../src/requests/core/hearing-date.ts';
import { getRequestDetail } from '../src/requests/request-detail.ts';
import { pickBuiltIns } from './support/calendar-days.ts';
import { useTestDeps } from './support/deps.ts';
import { addRequester, makeTenant } from './support/tenant.ts';

/**
 * NFR-7 on real requests (phase 4 T11). The answer key (`nfr7-cases.ts`) was counted by hand and
 * proves the pure clock engine. This file proves the same numbers survive the whole stack: each
 * case that has pauses is replayed with the real commands, at the instants the key names, and the
 * deadline is read the way the handler's screen reads it, from `getRequestDetail`.
 *
 * How a case becomes a real request:
 * - The tenant is provisioned at the case's start instant and the five built-in entries are picked
 *   then, so its calendar starts them at the next date from that day: Ramadan and Eid in March and
 *   May 2026 exist only for a tenant that picked them in 1447.
 * - A case's own entry, such as a season, is then added with `addCalendarDay` by the Tenant-Admin.
 * - The request is submitted and accepted at `start`, so the SLA clock starts there (FR-4.6).
 * - The key states a duration in minutes, which the SLA table cannot always give (Q21 is one day,
 *   and no row is). So the request's snapshotted `sla_minutes` (FR-1.5) is set to the case's
 *   duration after accept, which is the very column the clock reads.
 * - Each pause is made twice, once per real way to make one:
 *   question: the handler asks at `from`, the requester answers at `to`, on a legal_opinion;
 *   court: the handler starts a court wait at `from` and resumes at `to`, on a litigation_case.
 *   Both must give the key's deadline, since a pause is a pause whoever caused it.
 * - The clock is pinned with `fixedNow` for every command; nothing here reads the real time.
 */

const t = useTestDeps();

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

type Way = 'question' | 'court';
const WAYS: readonly Way[] = ['question', 'court'];

const withPauses = nfr7Cases.filter((c) => c.pauses.length > 0);

async function replay(c: DeadlineCase, way: Way) {
  const at = (instant: string) => ({ ...t.deps, now: fixedNow(new Date(instant)) });
  const tenant = await makeTenant(at(c.start));
  await pickBuiltIns(at(c.start), tenant);
  const admin = actorOf(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
  for (const entry of c.calendar.entries ?? []) {
    // No case with a pause has one of these yet; it must not pass by being skipped.
    if (entry.builtIn !== null || entry.changedYears.length > 0)
      throw new Error(`${c.id}: a built-in entry or a changed year is not replayed`);
    await addCalendarDay(at(c.start), admin, {
      kind: entry.kind,
      nameAr: 'دوام الصيف',
      nameEn: 'Summer hours',
      startDate: entry.startDate,
      lengthDays: entry.lengthDays,
      repeats: entry.repeats,
      hours: entry.kind === 'seasonal_hours' ? entry.hours : null,
    });
  }
  const gc = actorOf(tenant.tenantId, tenant.gc.id, ['gc']);
  const handler = actorOf(tenant.tenantId, tenant.handlerOne.id, ['handler']);
  const requesterRow = await addRequester(at(c.start), tenant, 'Sara');
  const requester = actorOf(tenant.tenantId, requesterRow.id, ['requester']);

  const description = 'Does the new overtime policy comply with the labour law?';
  const requestId = await createRequest(at(c.start), requester, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Overtime policy for Ramadan',
    description,
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  }).then(({ id }) => id);
  if (way === 'court')
    await editRequestInTriage(at(c.start), gc, requestId, {
      serviceType: 'litigation_case',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description,
    });
  await acceptRequest(at(c.start), gc, requestId, { handlerId: handler.userId });
  await t.deps.db
    .updateTable('requests')
    .set({ sla_minutes: c.durationMinutes })
    .where('tenant_id', '=', tenant.tenantId)
    .where('id', '=', requestId)
    .execute();

  const clockAt = async (instant: string) =>
    // The requester's own clock is always null, so the clock is read as the handler.
    (await getRequestDetail(at(instant), handler, requestId)).clock;

  for (const pause of c.pauses) {
    if (way === 'question') {
      const questionId = await postMessage(at(pause.from), handler, requestId, {
        kind: 'question',
        body: 'Which entity signed the offer?',
        attachmentIds: [],
        answersMessageId: null,
      });
      const during = await clockAt(pause.from);
      expect(during?.deadlineAt).toBeNull();
      expect(during?.pause?.kind).toBe('requester');
      await postMessage(at(pause.to), requester, requestId, {
        kind: 'answer',
        body: 'Acme Holding signed it.',
        attachmentIds: [],
        answersMessageId: questionId,
      });
    } else {
      await startCourtWait(at(pause.from), handler, requestId, {
        nextHearingDate: riyadhToday(new Date(pause.to)),
      });
      const during = await clockAt(pause.from);
      expect(during?.deadlineAt).toBeNull();
      expect(during?.pause?.kind).toBe('court');
      await endCourtWait(at(pause.to), handler, requestId);
    }
  }

  const lastEnd = c.pauses.at(-1)?.to ?? c.start;
  return { tenant, deadlineAt: (await clockAt(lastEnd))?.deadlineAt };
}

describe('NFR-7 answer key replayed through the real commands', () => {
  it('replays every answer-key case that has pauses', () => {
    expect(withPauses.map((c) => c.id)).toEqual(['Q19', 'Q20', 'Q21', 'Q22', 'Q25', 'Q26', 'Q43']);
  });

  for (const way of WAYS) {
    it.each(withPauses)(`$id by ${way}: $covers`, async (c) => {
      const { tenant, deadlineAt } = await replay(c, way);

      // The picked calendar must be the key's calendar for the days this case touches, or the
      // match below would be luck. Every key holiday and Ramadan range that overlaps the days
      // from the start to the expected deadline has to be in it, with the same dates.
      const picked = await getWorkingCalendar(t.deps.db, tenant.tenantId);
      const first = c.start.slice(0, 10);
      const last = c.expectedDeadline.slice(0, 10);
      const touched = (from: string, to: string) => from <= last && first <= to;
      const years = [...new Set([first, last].map((date) => Number(date.slice(0, 4))))];
      const periods = picked.days.flatMap((day) =>
        years.flatMap((year) => periodsTouching(day, year).map((period) => ({ ...period, day }))),
      );
      for (const date of c.calendar.holidays.filter((d) => touched(d, d))) {
        const day = periods.find(
          (p) => p.day.kind === 'holiday' && p.startDate <= date && date <= p.endDate,
        );
        expect(day, `holiday ${date} is picked`).toBeDefined();
      }
      for (const { from, to } of c.calendar.ramadan.filter((r) => touched(r.from, r.to))) {
        const range = periods.find(
          (p) => p.day.builtIn === 'ramadan' && p.startDate === from && p.endDate === to,
        );
        expect(range, `Ramadan ${from} to ${to} is picked`).toBeDefined();
      }

      for (const entry of c.calendar.entries ?? []) {
        expect(picked.days, `${entry.kind} from ${entry.startDate} is stored`).toContainEqual(
          entry,
        );
      }

      expect(deadlineAt).toBe(new Date(c.expectedDeadline).toISOString());
    });
  }
});
