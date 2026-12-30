import { describe, expect, it } from 'vitest';
import type { BuiltInDay, CalendarDay } from '../../core/calendar/calendar-day.ts';
import {
  type CalendarDayInput,
  checkCalendar,
  checkCalendarDay,
  trimNames,
} from './calendar-rules.ts';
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

const HOURS = { start: '07:00', end: '14:00' };

/** A season to add, and the same as a stored entry, from a first date, a length, and once or yearly. */
function season(startDate: string, lengthDays: number, repeats: 'once' | 'yearly') {
  const entry = { startDate, lengthDays, repeats, hours: HOURS };
  return {
    input: { kind: 'seasonal_hours' as const, nameAr: 'دوام', nameEn: 'Season', ...entry },
    stored: { kind: 'seasonal_hours' as const, builtIn: null, changedYears: [], ...entry },
  };
}

const RAMADAN: CalendarDay = {
  kind: 'seasonal_hours',
  builtIn: 'ramadan',
  startDate: '2027-02-08',
  lengthDays: 30,
  repeats: 'yearly',
  changedYears: [],
  hours: { start: '10:00', end: '16:00' },
};

describe('trimNames', () => {
  it('trims both names and nothing else', () => {
    const { input } = season('2027-07-01', 62, 'yearly');
    expect(trimNames({ ...input, nameAr: '  دوام الصيف ', nameEn: '\tSummer hours  ' })).toEqual({
      ...input,
      nameAr: 'دوام الصيف',
      nameEn: 'Summer hours',
    });
  });
});

describe('checkCalendarDay', () => {
  const holiday: CalendarDayInput = {
    kind: 'holiday',
    nameAr: 'ذكرى التأسيس',
    nameEn: 'Company anniversary',
    startDate: '2027-02-20',
    lengthDays: 1,
    repeats: 'yearly',
    hours: null,
  };
  const summer = season('2027-07-01', 62, 'yearly').input;

  const table: {
    name: string;
    input: CalendarDayInput;
    builtIn?: BuiltInDay;
    errors: { field: string; code: string }[];
  }[] = [
    { name: 'a holiday', input: holiday, errors: [] },
    { name: 'seasonal hours', input: summer, errors: [] },
    { name: 'a built-in Ramadan', input: summer, builtIn: 'ramadan', errors: [] },
    { name: 'a built-in holiday', input: holiday, builtIn: 'national_day', errors: [] },
    { name: 'Ramadan as a holiday', input: holiday, builtIn: 'ramadan', errors: invalid('kind') },
    {
      name: 'a built-in holiday as seasonal hours',
      input: summer,
      builtIn: 'founding_day',
      errors: invalid('kind'),
    },
    {
      name: 'no Arabic name',
      input: { ...holiday, nameAr: '' },
      errors: [{ field: 'nameAr', code: 'required' }],
    },
    {
      name: 'both names only spaces',
      input: trimNames({ ...holiday, nameAr: '   ', nameEn: ' ' }),
      errors: [
        { field: 'nameAr', code: 'required' },
        { field: 'nameEn', code: 'required' },
      ],
    },
    {
      name: 'a start on 1969-12-31',
      input: { ...holiday, startDate: '1969-12-31' },
      errors: invalid('startDate'),
    },
    { name: 'a start on 1970-01-01', input: { ...holiday, startDate: '1970-01-01' }, errors: [] },
    { name: 'a start on 2200-12-31', input: { ...holiday, startDate: '2200-12-31' }, errors: [] },
    {
      name: 'a start on 2201-01-01',
      input: { ...holiday, startDate: '2201-01-01' },
      errors: invalid('startDate'),
    },
    { name: 'a yearly holiday of 365 days', input: { ...holiday, lengthDays: 365 }, errors: [] },
    {
      name: 'a yearly holiday of 366 days',
      input: { ...holiday, lengthDays: 366 },
      errors: invalid('lengthDays'),
    },
    {
      name: 'a yearly Eid al-Fitr of 353 days',
      input: { ...holiday, lengthDays: 353 },
      builtIn: 'eid_al_fitr',
      errors: [],
    },
    {
      name: 'a yearly Eid al-Fitr of 354 days',
      input: { ...holiday, lengthDays: 354 },
      builtIn: 'eid_al_fitr',
      errors: invalid('lengthDays'),
    },
    {
      name: 'a holiday of 366 days, once',
      input: { ...holiday, repeats: 'once', lengthDays: 366 },
      errors: [],
    },
    { name: 'a holiday with hours', input: { ...holiday, hours: HOURS }, errors: invalid('hours') },
    { name: 'a season without hours', input: { ...summer, hours: null }, errors: invalid('hours') },
    {
      name: 'hours ending when they start',
      input: { ...summer, hours: { start: '10:00', end: '10:00' } },
      errors: invalid('hours'),
    },
    {
      name: 'a bad kind, a start in 2201, and no hours, in field order',
      input: { ...summer, startDate: '2201-01-01', hours: null },
      builtIn: 'national_day',
      errors: [...invalid('kind'), ...invalid('startDate'), ...invalid('hours')],
    },
  ];

  it.each(table)('$name', ({ input, builtIn, errors }) => {
    expect(checkCalendarDay(input, builtIn ?? null, [])).toEqual(errors);
  });

  it('asks about shared days only when the start date and the length are good', () => {
    const others = [season('2027-07-01', 62, 'yearly').stored];
    expect(checkCalendarDay({ ...summer, lengthDays: 366 }, null, others)).toEqual(
      invalid('lengthDays'),
    );
  });

  const overlaps = [{ field: 'startDate', code: 'overlaps' }];
  const pairs: {
    name: string;
    one: ReturnType<typeof season>;
    other: ReturnType<typeof season>;
    shared: boolean;
  }[] = [
    {
      name: 'it ends on 31 August',
      one: season('2027-07-01', 62, 'yearly'),
      other: season('2027-09-01', 5, 'yearly'),
      shared: false,
    },
    {
      name: 'from 31 August',
      one: season('2027-07-01', 62, 'yearly'),
      other: season('2027-08-31', 5, 'yearly'),
      shared: true,
    },
    {
      name: 'a once season in 2030',
      one: season('2027-07-01', 62, 'yearly'),
      other: season('2030-07-10', 3, 'once'),
      shared: true,
    },
    {
      name: 'a once season before the first year',
      one: season('2027-07-01', 62, 'yearly'),
      other: season('2026-07-10', 3, 'once'),
      shared: false,
    },
    {
      name: '29 February and 28 February, first in 2029',
      one: season('2028-02-29', 1, 'yearly'),
      other: season('2027-02-28', 1, 'yearly'),
      shared: true,
    },
    {
      name: '29 February and 1 March, in no year',
      one: season('2028-02-29', 1, 'yearly'),
      other: season('2027-03-01', 1, 'yearly'),
      shared: false,
    },
    {
      // The winter ends on 29 February in 2028 and on 1 March in 2029.
      name: 'a winter of 121 days and 1 March, first in 2029',
      one: season('2027-11-01', 121, 'yearly'),
      other: season('2028-03-01', 1, 'yearly'),
      shared: true,
    },
  ];

  it.each(pairs)('two seasons, $name, in both orders', ({ one, other, shared }) => {
    const errors = shared ? overlaps : [];
    expect(checkCalendarDay(one.input, null, [other.stored])).toEqual(errors);
    expect(checkCalendarDay(other.input, null, [one.stored])).toEqual(errors);
  });

  it('lets a season share days with the built-in Ramadan, in both directions', () => {
    const long = season('2027-01-01', 90, 'yearly');
    expect(checkCalendarDay(long.input, null, [RAMADAN])).toEqual([]);
    const ramadan: CalendarDayInput = {
      kind: 'seasonal_hours',
      nameAr: 'رمضان',
      nameEn: 'Ramadan',
      startDate: '2027-02-08',
      lengthDays: 30,
      repeats: 'yearly',
      hours: { start: '10:00', end: '16:00' },
    };
    expect(checkCalendarDay(ramadan, 'ramadan', [long.stored])).toEqual([]);
  });

  it('lets a holiday share days with a season', () => {
    const others = [season('2027-07-01', 62, 'yearly').stored];
    expect(checkCalendarDay({ ...holiday, startDate: '2027-07-05' }, null, others)).toEqual([]);
  });
});
