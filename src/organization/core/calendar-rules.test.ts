import { describe, expect, it } from 'vitest';
import { type CalendarDayInput, checkCalendar, checkCalendarDay } from './calendar-rules.ts';
import type { CalendarSettings } from './settings-events.ts';

const valid: CalendarSettings = {
  timeZone: 'Asia/Riyadh',
  workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
  workingHours: { start: '08:00', end: '17:00' },
};

const invalid = (field: string) => [{ field, code: 'invalid_value' }];

describe('checkCalendar', () => {
  const table: { name: string; input: CalendarSettings; errors: ReturnType<typeof invalid> }[] = [
    { name: 'the default calendar', input: valid, errors: [] },
    { name: 'another IANA zone', input: { ...valid, timeZone: 'Europe/London' }, errors: [] },
    { name: 'UTC', input: { ...valid, timeZone: 'UTC' }, errors: [] },
    { name: 'one work day', input: { ...valid, workDays: ['friday'] }, errors: [] },
    {
      name: 'all seven days',
      input: {
        ...valid,
        workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'],
      },
      errors: [],
    },
    {
      name: 'a short day',
      input: { ...valid, workingHours: { start: '09:00', end: '09:01' } },
      errors: [],
    },
    {
      name: 'an unknown zone',
      input: { ...valid, timeZone: 'Mars/Olympus' },
      errors: invalid('timezone'),
    },
    { name: 'an empty zone', input: { ...valid, timeZone: '' }, errors: invalid('timezone') },
    { name: 'a bare offset', input: { ...valid, timeZone: '+03:00' }, errors: invalid('timezone') },
    { name: 'no work days', input: { ...valid, workDays: [] }, errors: invalid('workDays') },
    {
      name: 'a repeated work day',
      input: { ...valid, workDays: ['sunday', 'monday', 'sunday'] },
      errors: invalid('workDays'),
    },
    {
      name: 'hours ending before they start',
      input: { ...valid, workingHours: { start: '17:00', end: '08:00' } },
      errors: invalid('workingHours'),
    },
    {
      name: 'hours ending when they start',
      input: { ...valid, workingHours: { start: '08:00', end: '08:00' } },
      errors: invalid('workingHours'),
    },
    {
      name: 'all three wrong, in field order',
      input: { timeZone: 'Nope', workDays: [], workingHours: { start: '10:00', end: '09:00' } },
      errors: [...invalid('timezone'), ...invalid('workDays'), ...invalid('workingHours')],
    },
  ];

  it.each(table)('$name', ({ input, errors }) => {
    expect(checkCalendar(input)).toEqual(errors);
  });
});

describe('checkCalendarDay', () => {
  const holiday: CalendarDayInput = {
    kind: 'holiday',
    startDate: '2027-03-10',
    endDate: '2027-03-13',
    hours: null,
  };
  const ramadan: CalendarDayInput = {
    kind: 'ramadan',
    startDate: '2027-02-08',
    endDate: '2027-03-09',
    hours: { start: '10:00', end: '16:00' },
  };
  const other = { startDate: '2027-03-09', endDate: '2027-04-01' };

  const table: {
    name: string;
    input: CalendarDayInput;
    others?: { startDate: string; endDate: string }[];
    errors: { field: string; code: string }[];
  }[] = [
    { name: 'a holiday', input: holiday, errors: [] },
    { name: 'a one-day holiday', input: { ...holiday, endDate: '2027-03-10' }, errors: [] },
    {
      name: 'a past holiday',
      input: { ...holiday, startDate: '2001-01-01', endDate: '2001-01-01' },
      errors: [],
    },
    { name: 'a Ramadan range', input: ramadan, errors: [] },
    {
      name: 'a holiday with hours',
      input: { ...holiday, hours: { start: '10:00', end: '16:00' } },
      errors: invalid('hours'),
    },
    {
      name: 'a Ramadan range without hours',
      input: { ...ramadan, hours: null },
      errors: invalid('hours'),
    },
    {
      name: 'Ramadan hours ending when they start',
      input: { ...ramadan, hours: { start: '10:00', end: '10:00' } },
      errors: invalid('hours'),
    },
    {
      name: 'an end date before the start date',
      input: { ...holiday, endDate: '2027-03-09' },
      errors: invalid('endDate'),
    },
    {
      name: 'a Ramadan range sharing one day with another',
      input: ramadan,
      others: [other],
      errors: [{ field: 'startDate', code: 'overlaps' }],
    },
    {
      name: 'a Ramadan range just before another',
      input: { ...ramadan, endDate: '2027-03-08' },
      others: [other],
      errors: [],
    },
    {
      name: 'a Ramadan range inside another',
      input: { ...ramadan, startDate: '2027-03-15', endDate: '2027-03-16' },
      others: [other],
      errors: [{ field: 'startDate', code: 'overlaps' }],
    },
    {
      name: 'a holiday over a Ramadan range',
      input: { ...holiday, startDate: '2027-03-09' },
      others: [other],
      errors: [],
    },
    {
      name: 'a backwards Ramadan range, judged without the overlap',
      input: { ...ramadan, startDate: '2027-03-20', endDate: '2027-03-10' },
      others: [other],
      errors: invalid('endDate'),
    },
    {
      name: 'bad hours and a bad range, in field order',
      input: { ...ramadan, hours: null, endDate: '2027-01-01' },
      errors: [...invalid('hours'), ...invalid('endDate')],
    },
  ];

  it.each(table)('$name', ({ input, others, errors }) => {
    expect(checkCalendarDay(input, others ?? [])).toEqual(errors);
  });
});
