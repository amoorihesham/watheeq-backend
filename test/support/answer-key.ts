import type { WorkingCalendar } from '../../src/core/calendar/working-calendar.ts';
import type { ClosedPause } from '../../src/core/clock-engine/deadline.ts';
import type { Calendar, DeadlineCase } from '../../src/core/clock-engine/nfr7-cases.ts';

/** The FR-1.2 calendar with the answer key's holidays and Ramadan ranges (its rules 1 and 2). */
export function fromAnswerKey(calendar: Calendar): WorkingCalendar {
  return {
    timeZone: 'Asia/Riyadh',
    workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
    workingHours: { start: '08:00', end: '17:00' },
    days: [
      ...calendar.holidays.map((date) => ({
        kind: 'holiday' as const,
        startDate: date,
        endDate: date,
      })),
      ...calendar.ramadan.map((r) => ({
        kind: 'ramadan' as const,
        startDate: r.from,
        endDate: r.to,
        hours: { start: '10:00', end: '16:00' },
      })),
    ],
  };
}

/** A case's pauses as engine input. */
export function pausesOf(c: DeadlineCase): ClosedPause[] {
  return c.pauses.map((p) => ({ from: new Date(p.from), to: new Date(p.to) }));
}

/** The plain FR-1.2 calendar, with no holidays and no Ramadan. */
export const fr12 = fromAnswerKey({ holidays: [], ramadan: [] });
