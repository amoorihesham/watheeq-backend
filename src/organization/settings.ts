import type { Actor } from '../core/actor.ts';
import {
  BUILT_IN_DAYS,
  type CalendarPeriod,
  lengthInDays,
  periodInYear,
  periodsTouching,
} from '../core/calendar/calendar-day.ts';
import { dateIn } from '../core/calendar/time-zone.ts';
import { type HoursRange, toWeekdays, type Weekday } from '../core/calendar/working-calendar.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { suggestedEntry } from './core/built-in-days.ts';
import type { SlaPolicy } from './core/default-sla-policies.ts';
import { canManageOrg, canReadSla } from './core/policies.ts';
import type { CalendarDayValues } from './core/settings-events.ts';
import {
  type CalendarDayRow,
  findCalendarDay,
  findCalendarDays,
  findEmailDomains,
  findSlaPolicies,
  findWorkingCalendar,
} from './queries.ts';
import { toCalendarDay } from './working-calendar.ts';

export type EmailDomainView = { id: string; domain: string; createdAt: string };

/** The tenant's registered email domains, oldest first, for `GET /email-domains` (FR-1.1). */
export async function listEmailDomains(
  { db }: Pick<Deps, 'db'>,
  actor: Actor,
): Promise<{ items: EmailDomainView[] }> {
  if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const rows = await findEmailDomains(db, actor.tenantId);
  return {
    items: rows.map((row) => ({
      id: row.id,
      domain: row.domain,
      createdAt: row.created_at.toISOString(),
    })),
  };
}

/** One of the tenant's domains as the reply of `POST /email-domains` shows it. */
export async function getEmailDomain(
  deps: Pick<Deps, 'db'>,
  actor: Actor,
  id: string,
): Promise<EmailDomainView> {
  const found = (await listEmailDomains(deps, actor)).items.find((item) => item.id === id);
  if (!found) throw new Refusal('not_found', 'not_found');
  return found;
}

export type CalendarView = {
  timezone: string;
  workDays: Weekday[];
  workingHours: HoursRange;
};

/** The tenant's week and hours for `GET /calendar` and the reply of `PUT /calendar` (FR-1.2). */
export async function getCalendar({ db }: Pick<Deps, 'db'>, actor: Actor): Promise<CalendarView> {
  if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const row = await findWorkingCalendar(db, actor.tenantId);
  // Every tenant is provisioned with a calendar, so a missing one is a defect, not a refusal.
  if (!row) throw new Error(`Tenant ${actor.tenantId} has no working calendar`);
  return {
    timezone: row.time_zone,
    workDays: toWeekdays(row.work_days),
    workingHours: { start: row.working_start, end: row.working_end },
  };
}

export type CalendarDayView = CalendarDayValues;

export type CalendarOccurrenceView = CalendarPeriod & { lengthDays: number };

export type ListedCalendarDayView = CalendarDayView & {
  occurrences: CalendarOccurrenceView[];
};

/** A period as the contract's `CalendarDayOccurrence` shows it. */
function toOccurrence(period: CalendarPeriod): CalendarOccurrenceView {
  return { ...period, lengthDays: lengthInDays(period.startDate, period.endDate) };
}

/** A stored entry as the contract's `CalendarDay` and the event builders show it. */
export function toCalendarDayView(row: CalendarDayRow): CalendarDayView {
  return {
    id: row.id,
    kind: row.kind,
    builtIn: row.built_in,
    nameAr: row.name_ar,
    nameEn: row.name_en,
    startDate: row.start_date,
    lengthDays: row.length_days,
    repeats: row.repeats,
    hours:
      row.hours_start !== null && row.hours_end !== null
        ? { start: row.hours_start, end: row.hours_end }
        : null,
  };
}

/**
 * The tenant's entries with a period that touches a Gregorian year, for `GET /calendar/days`
 * (FR-1.3), each once with those periods whole, ordered by the first one's start, then the ID.
 * The periods come from the same function the clock walks, so a list and a deadline cannot
 * disagree. Without `year`, the year is the current one in the tenant's time zone.
 */
export async function listCalendarDays(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  query: { year?: number },
): Promise<{ items: ListedCalendarDayView[] }> {
  if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const year = query.year ?? Number((await today({ db, now }, actor.tenantId)).slice(0, 4));
  const rows = await findCalendarDays(db, actor.tenantId);
  const listed = rows.flatMap((row) => {
    const periods = periodsTouching(toCalendarDay(row), year);
    const [first] = periods;
    if (!first) return [];
    const occurrences = periods.map(toOccurrence);
    return [{ start: first.startDate, item: { ...toCalendarDayView(row), occurrences } }];
  });
  listed.sort((a, b) => a.start.localeCompare(b.start) || a.item.id.localeCompare(b.item.id));
  return { items: listed.map(({ item }) => item) };
}

/** Today's date in the tenant's time zone. */
async function today({ db, now }: Pick<Deps, 'db' | 'now'>, tenantId: string) {
  const calendar = await findWorkingCalendar(db, tenantId);
  if (!calendar) throw new Error(`Tenant ${tenantId} has no working calendar`);
  return dateIn(calendar.time_zone, now());
}

/**
 * The built-in entries the tenant does not have, for `GET /calendar/suggestions` (FR-1.13), each
 * with its next expected date, ordered by that date, then the mark. Only the mark counts: an entry
 * of the company's own with the same name or date hides nothing.
 */
export async function listCalendarSuggestions(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
): Promise<{ items: ReturnType<typeof suggestedEntry>[] }> {
  if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const date = await today({ db, now }, actor.tenantId);
  const held = new Set((await findCalendarDays(db, actor.tenantId)).map((row) => row.built_in));
  const items = BUILT_IN_DAYS.filter((builtIn) => !held.has(builtIn)).map((builtIn) =>
    suggestedEntry(builtIn, date),
  );
  items.sort(
    (a, b) => a.startDate.localeCompare(b.startDate) || a.builtIn.localeCompare(b.builtIn),
  );
  return { items };
}

/** One of the tenant's days as the reply of `POST` and `PUT /calendar/days` shows it. */
export async function getCalendarDay(
  { db }: Pick<Deps, 'db'>,
  actor: Actor,
  id: string,
): Promise<CalendarDayView> {
  if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const row = await findCalendarDay(db, actor.tenantId, id);
  if (!row) throw new Refusal('not_found', 'not_found');
  return toCalendarDayView(row);
}

/** One year of a yearly entry as the reply of `PUT /calendar/days/{id}/years/{repeatYear}` shows it. */
export async function getCalendarDayYear(
  { db }: Pick<Deps, 'db'>,
  actor: Actor,
  { dayId, repeatYear }: { dayId: string; repeatYear: number },
): Promise<CalendarOccurrenceView> {
  if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const row = await findCalendarDay(db, actor.tenantId, dayId);
  const period = row ? periodInYear(toCalendarDay(row), repeatYear) : null;
  if (!period) throw new Refusal('not_found', 'not_found');
  return toOccurrence(period);
}

export type SlaPolicyView = Pick<
  SlaPolicy,
  'serviceType' | 'priority' | 'slaWorkingDays' | 'noticeWorkingHours'
> & { updatedAt: string };

/**
 * The tenant's deadlines for `GET /sla-policies` (FR-1.4), service type then priority. The GC and
 * the Tenant-Admin read it (`team.manage`), and so does anyone with `request.triage`.
 */
export async function listSlaPolicies(
  { db }: Pick<Deps, 'db'>,
  actor: Actor,
): Promise<{ items: SlaPolicyView[] }> {
  if (!canReadSla(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const rows = await findSlaPolicies(db, actor.tenantId);
  return {
    items: rows.map((row) => ({
      serviceType: row.service_type,
      priority: row.priority,
      slaWorkingDays: row.sla_working_days,
      noticeWorkingHours: row.notice_working_hours,
      updatedAt: row.updated_at.toISOString(),
    })),
  };
}

/** One policy as the reply of `PUT /sla-policies/{serviceType}/{priority}` shows it. */
export async function getSlaPolicy(
  deps: Pick<Deps, 'db'>,
  actor: Actor,
  key: Pick<SlaPolicy, 'serviceType' | 'priority'>,
): Promise<SlaPolicyView> {
  const found = (await listSlaPolicies(deps, actor)).items.find(
    (item) => item.serviceType === key.serviceType && item.priority === key.priority,
  );
  // Every tenant is provisioned with all ten rows, so a missing one is a defect, not a refusal.
  if (!found) throw new Error(`Tenant ${actor.tenantId} has no SLA policy ${key.serviceType}`);
  return found;
}
