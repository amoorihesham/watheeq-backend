import type { BuiltInDay } from '../../core/calendar/calendar-day.ts';
import type { HoursRange, Weekday } from '../../core/calendar/working-calendar.ts';
import type { SlaPolicy } from './default-sla-policies.ts';

/**
 * The record-of-changes event for each settings change (Q4, contract `AuditEvent`).
 * Pure: a builder takes the values before and after and returns the event, so the keys of every
 * settings code live in one file and a person's name cannot slip into one by accident (ADR 0005).
 * Every key is always present; a pair `fromX` and `toX` holds the old and the new value of `X`.
 */

export type SettingsEvent = {
  action: string;
  targetType: 'email_domain' | 'calendar' | 'calendar_day' | 'sla_policy';
  targetId: string;
  data: { [key: string]: string | number | boolean | null | string[] | number[] };
};

export type EmailDomainValues = { id: string; domain: string };

export type CalendarSettings = {
  timeZone: string;
  workDays: readonly Weekday[];
  workingHours: HoursRange;
};

export type CalendarDayValues = {
  id: string;
  /** Null for the company's own entry. */
  builtIn: BuiltInDay | null;
  kind: 'holiday' | 'seasonal_hours';
  nameAr: string;
  nameEn: string;
  startDate: string;
  lengthDays: number;
  repeats: 'once' | 'yearly';
  /** Null for a holiday. */
  hours: HoursRange | null;
};

export type SlaPolicyValues = Pick<SlaPolicy, 'serviceType' | 'priority'> &
  Pick<SlaPolicy, 'slaWorkingDays' | 'noticeWorkingHours'>;

export function emailDomainAdded(domain: EmailDomainValues): SettingsEvent {
  return {
    action: 'email_domain.added',
    targetType: 'email_domain',
    targetId: domain.id,
    data: { domain: domain.domain },
  };
}

/** The ID no longer points at a row; the domain name is what the record keeps. */
export function emailDomainRemoved(domain: EmailDomainValues): SettingsEvent {
  return {
    action: 'email_domain.removed',
    targetType: 'email_domain',
    targetId: domain.id,
    data: { domain: domain.domain },
  };
}

/** The calendar has no ID of its own, so its target is the tenant. */
export function calendarUpdated(
  tenantId: string,
  before: CalendarSettings,
  after: CalendarSettings,
): SettingsEvent {
  return {
    action: 'calendar.updated',
    targetType: 'calendar',
    targetId: tenantId,
    data: {
      fromTimezone: before.timeZone,
      toTimezone: after.timeZone,
      fromWorkDays: [...before.workDays],
      toWorkDays: [...after.workDays],
      fromStartTime: before.workingHours.start,
      toStartTime: after.workingHours.start,
      fromEndTime: before.workingHours.end,
      toEndTime: after.workingHours.end,
    },
  };
}

/** An entry without its names, which never enter the record (ADR 0005). */
function dayData(day: CalendarDayValues) {
  return {
    kind: day.kind,
    builtIn: day.builtIn,
    repeats: day.repeats,
    startDate: day.startDate,
    lengthDays: day.lengthDays,
    startTime: day.hours?.start ?? null,
    endTime: day.hours?.end ?? null,
  };
}

export function calendarDayAdded(day: CalendarDayValues): SettingsEvent {
  return {
    action: 'calendar_day.added',
    targetType: 'calendar_day',
    targetId: day.id,
    data: dayData(day),
  };
}

/** Holds the values removed; the ID no longer points at a row. */
export function calendarDayRemoved(day: CalendarDayValues): SettingsEvent {
  return {
    action: 'calendar_day.removed',
    targetType: 'calendar_day',
    targetId: day.id,
    data: dayData(day),
  };
}

/**
 * The names are read only to say whether they changed. `droppedYears` are the years whose own
 * dates the edit dropped, empty when none.
 */
export function calendarDayUpdated(
  before: CalendarDayValues,
  after: CalendarDayValues,
  droppedYears: readonly number[],
): SettingsEvent {
  const from = dayData(before);
  const to = dayData(after);
  return {
    action: 'calendar_day.updated',
    targetType: 'calendar_day',
    targetId: after.id,
    data: {
      builtIn: to.builtIn,
      fromKind: from.kind,
      toKind: to.kind,
      fromRepeats: from.repeats,
      toRepeats: to.repeats,
      fromStartDate: from.startDate,
      toStartDate: to.startDate,
      fromLengthDays: from.lengthDays,
      toLengthDays: to.lengthDays,
      fromStartTime: from.startTime,
      toStartTime: to.startTime,
      fromEndTime: from.endTime,
      toEndTime: to.endTime,
      namesChanged: before.nameAr !== after.nameAr || before.nameEn !== after.nameEn,
      droppedYears: [...droppedYears],
    },
  };
}

type YearValues = Pick<CalendarDayValues, 'startDate' | 'lengthDays'>;

function yearEvent(
  action: 'calendar_day.year_changed' | 'calendar_day.year_reset',
  day: Pick<CalendarDayValues, 'id' | 'builtIn'>,
  repeatYear: number,
  from: YearValues,
  to: YearValues,
): SettingsEvent {
  return {
    action,
    targetType: 'calendar_day',
    targetId: day.id,
    data: {
      builtIn: day.builtIn,
      repeatYear,
      fromStartDate: from.startDate,
      toStartDate: to.startDate,
      fromLengthDays: from.lengthDays,
      toLengthDays: to.lengthDays,
    },
  };
}

/** `from` is the period the year had, changed before or not. */
export function calendarDayYearChanged(
  day: Pick<CalendarDayValues, 'id' | 'builtIn'>,
  repeatYear: number,
  from: YearValues,
  to: YearValues,
): SettingsEvent {
  return yearEvent('calendar_day.year_changed', day, repeatYear, from, to);
}

/** `from` is the changed period, `to` the one the rule gives. */
export function calendarDayYearReset(
  day: Pick<CalendarDayValues, 'id' | 'builtIn'>,
  repeatYear: number,
  from: YearValues,
  to: YearValues,
): SettingsEvent {
  return yearEvent('calendar_day.year_reset', day, repeatYear, from, to);
}

/** One policy row is one service type and priority; the row has no ID, so the target is the tenant. */
export function slaPolicyUpdated(
  tenantId: string,
  before: SlaPolicyValues,
  after: SlaPolicyValues,
): SettingsEvent {
  if (before.serviceType !== after.serviceType || before.priority !== after.priority) {
    throw new Error('An SLA policy event compares one policy row with itself');
  }
  return {
    action: 'sla_policy.updated',
    targetType: 'sla_policy',
    targetId: tenantId,
    data: {
      serviceType: after.serviceType,
      priority: after.priority,
      fromSlaWorkingDays: before.slaWorkingDays,
      toSlaWorkingDays: after.slaWorkingDays,
      fromNoticeWorkingHours: before.noticeWorkingHours,
      toNoticeWorkingHours: after.noticeWorkingHours,
    },
  };
}
