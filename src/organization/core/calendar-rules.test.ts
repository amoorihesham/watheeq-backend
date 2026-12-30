import { describe, expect, it } from 'vitest';
import type { BuiltInDay, CalendarDay, ChangedYear } from '../../core/calendar/calendar-day.ts';
import {
  type CalendarDayInput,
  checkCalendar,
  checkCalendarDay,
  checkChangedYear,
  splitChangedYears,
  trimNames,
  yearExists,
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
      input: { ...valid, workingHours: { start: '09:00', end: '10:00' } },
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

/* The shortest working day is one hour (FR-1.16), for normal and for seasonal hours alike. */
describe('the shortest working day', () => {
  const rows = [
    ['08:00', '09:00', true],
    ['08:00', '08:59', false],
    ['09:59', '10:59', true],
    ['09:59', '10:58', false],
    ['22:59', '23:59', true],
    ['23:00', '23:59', false],
    ['00:00', '23:59', true],
    ['08:00', '08:00', false],
    ['17:00', '08:00', false],
  ] as const;

  it.each(rows)('hours of %s to %s are accepted: %s', (start, end, accepted) => {
    const hours = { start, end };
    const { input } = season('2027-07-01', 62, 'yearly');
    const ramadan = { ...input, startDate: '2027-02-08', lengthDays: 30, hours };
    const errors = (field: string) => (accepted ? [] : invalid(field));

    expect(checkCalendar({ ...valid, workingHours: hours })).toEqual(errors('workingHours'));
    expect(checkCalendarDay({ ...input, hours }, null, [])).toEqual(errors('hours'));
    expect(checkCalendarDay(ramadan, 'ramadan', [])).toEqual(errors('hours'));
  });

  it('accepts one work day of one hour', () => {
    const calendar = { ...valid, workingHours: { start: '08:00', end: '09:00' } };

    expect(checkCalendar({ ...calendar, workDays: ['sunday'] })).toEqual([]);
  });
});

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

  /* 1970-01-01 to 2200-12-31 is 84,371 days: a one-time entry ends by the last date. */
  it.each([
    ['1970-01-01', 84_371, []],
    ['2200-12-31', 1, []],
    ['2200-12-31', 2, invalid('lengthDays')],
    ['1970-01-02', 84_371, invalid('lengthDays')],
  ])('once from %s for %i days, as a holiday and as seasonal hours', (startDate, days, errors) => {
    const entry = { startDate, lengthDays: days, repeats: 'once' as const };

    expect(checkCalendarDay({ ...holiday, ...entry }, null, [])).toEqual(errors);
    expect(checkCalendarDay({ ...summer, ...entry }, null, [])).toEqual(errors);
  });

  it('judges the last day only of a start date it accepts', () => {
    const input = { ...holiday, repeats: 'once' as const, startDate: '2201-01-01' };

    expect(checkCalendarDay({ ...input, lengthDays: 84_371 }, null, [])).toEqual(
      invalid('startDate'),
    );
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

  // 20 years from 2020-01-01 end on 2039-12-31; 3,834 days end on 2030-06-30.
  it.each([
    [7305, true],
    [3834, false],
  ])('a yearly season from July 2030 and a once season of %i days from 2020', (days, shared) => {
    const later = season('2030-07-01', 5, 'yearly');
    const long = season('2020-01-01', days, 'once');
    const errors = shared ? overlaps : [];

    expect(checkCalendarDay(later.input, null, [long.stored])).toEqual(errors);
    expect(checkCalendarDay(long.input, null, [later.stored])).toEqual(errors);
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

const OVERLAPS = [{ field: 'startDate', code: 'overlaps' }];

const changedYear = (repeatYear: number, startDate: string, lengthDays = 1): ChangedYear => ({
  repeatYear,
  startDate,
  lengthDays,
});

describe('splitChangedYears', () => {
  const eid: CalendarDay = {
    kind: 'holiday',
    builtIn: 'eid_al_fitr',
    startDate: '2027-03-09',
    lengthDays: 4,
    repeats: 'yearly',
    changedYears: [changedYear(1448, '2027-03-10', 4), changedYear(1455, '2033-12-24', 4)],
  };
  const [first, later] = eid.changedYears;

  it('keeps every change under another length', () => {
    expect(splitChangedYears({ ...eid, lengthDays: 6 })).toEqual({
      kept: [first, later],
      dropped: [],
    });
  });

  it('drops the years before a new first year', () => {
    // 2028-02-26 is in the Hijri year 1449.
    expect(splitChangedYears({ ...eid, startDate: '2028-02-26' })).toEqual({
      kept: [later],
      dropped: [1448],
    });
  });

  it('keeps none of a one-time entry, and names them in ascending order', () => {
    const once = {
      ...eid,
      repeats: 'once' as const,
      changedYears: [...eid.changedYears].reverse(),
    };
    expect(splitChangedYears(once)).toEqual({ kept: [], dropped: [1448, 1455] });
  });
});

describe('yearExists', () => {
  const eid: CalendarDay = {
    kind: 'holiday',
    builtIn: 'eid_al_fitr',
    startDate: '2027-03-09',
    lengthDays: 4,
    repeats: 'yearly',
    changedYears: [],
  };

  // 1627 starts on 2200-11-09 and 1628 in 2201.
  it.each([
    [1447, false],
    [1448, true],
    [1627, true],
    [1628, false],
  ])('for the year %i is %s', (repeatYear, exists) => {
    expect(yearExists(eid, repeatYear)).toBe(exists);
  });

  it('is false for every year of a one-time entry', () => {
    expect(yearExists({ ...eid, repeats: 'once' }, 1448)).toBe(false);
  });

  it('drops a changed year that the new start moves past 2200', () => {
    const [first, last] = [changedYear(1448, '2027-05-17', 4), changedYear(1627, '2200-11-10', 4)];
    // On the tenth of Dhu al-Hijjah, 1627 would start in January 2201.
    const moved = { ...eid, startDate: '2027-05-16', changedYears: [first, last] };

    expect(splitChangedYears(moved)).toEqual({ kept: [first], dropped: [1627] });
  });
});

describe('checkCalendarDay with changed years', () => {
  const holiday = (startDate: string, lengthDays = 1): CalendarDayInput => ({
    kind: 'holiday',
    nameAr: 'إجازة',
    nameEn: 'Holiday',
    startDate,
    lengthDays,
    repeats: 'yearly',
    hours: null,
  });

  /** The stored entry with these values and changed years, so an input equal to it moves nothing. */
  const storedAs = (input: CalendarDayInput, changedYears: ChangedYear[]) => ({
    ...input,
    builtIn: null,
    changedYears,
  });

  it.each([
    ['2027-05-02', 1, changedYear(2027, '2028-05-01'), [], '2028 starts the day after'],
    ['2027-05-01', 1, changedYear(2027, '2028-05-01'), OVERLAPS, 'the same day as 2028'],
    ['2027-04-20', 1, changedYear(2027, '2028-05-01'), OVERLAPS, '2028 would come before 2027'],
    ['2027-05-10', 10, changedYear(2028, '2027-05-20'), [], '2027 ends on 19 May'],
    ['2027-05-10', 11, changedYear(2028, '2027-05-20'), OVERLAPS, '2027 ends on 20 May'],
    ['2027-05-10', 1, changedYear(2027, '2026-05-11'), [], 'the day after 2026 would have ended'],
    ['2027-05-11', 1, changedYear(2027, '2026-05-11'), OVERLAPS, 'the day of 2026 itself'],
  ])('from %s for %i days with %o', (startDate, lengthDays, change, errors) => {
    const input = holiday(startDate, lengthDays);
    expect(checkCalendarDay(input, null, [], storedAs(input, [change]))).toEqual(errors);
  });

  it.each([
    ['2028-06-01', []],
    ['2028-05-15', OVERLAPS],
  ])('takes two changed neighbours as they are, 2028 on %s', (secondStart, errors) => {
    const changes = [changedYear(2027, '2028-05-20'), changedYear(2028, secondStart)];
    const input = holiday('2027-05-10');
    expect(checkCalendarDay(input, null, [], storedAs(input, changes))).toEqual(errors);
  });

  it.each([
    ['2028-01-01', '2027-12-30', changedYear(2028, '2028-01-02'), OVERLAPS],
    ['2027-12-30', '2028-01-01', changedYear(2028, '2028-12-28'), OVERLAPS],
    ['2027-02-10', '2027-10-10', changedYear(2028, '2028-02-12'), OVERLAPS],
    ['2027-02-10', '2027-05-10', changedYear(2028, '2028-02-12'), []],
    // 2028-08-11 is 183 days after 2028-02-10, and 2028-08-12 is 184.
    ['2027-02-10', '2027-08-11', changedYear(2028, '2028-02-12'), []],
    ['2027-02-10', '2027-08-12', changedYear(2028, '2028-02-12'), OVERLAPS],
  ])(
    'judges a move from %s to %s by how far it moves a changed year',
    (from, to, change, errors) => {
      const before = holiday(from);
      expect(checkCalendarDay(holiday(to), null, [], storedAs(before, [change]))).toEqual(errors);
      expect(checkCalendarDay(holiday(to), null, [], storedAs(before, []))).toEqual([]);
    },
  );

  it('refuses an Eid moved so far that a changed year would be another period', () => {
    const eid = holiday('2027-03-09', 4);
    const stored = {
      ...storedAs(eid, [changedYear(1448, '2027-03-10', 4)]),
      builtIn: 'eid_al_fitr' as const,
    };

    // The 1448 the rule gives moves from 2027-03-09 to 2026-07-10, 242 days.
    const moved = { ...eid, startDate: '2026-07-10' };
    expect(checkCalendarDay(moved, 'eid_al_fitr', [], stored)).toEqual(OVERLAPS);
  });

  /** Summer from 2027-07-01 for 62 days, with these years changed: as an input and as stored. */
  const summer = (changedYears: ChangedYear[]) => {
    const { input, stored } = season('2027-07-01', 62, 'yearly');
    return { input, stored: { ...stored, changedYears } };
  };
  const tenToOctober = Array.from({ length: 10 }, (_, i) =>
    changedYear(2027 + i, `${2027 + i}-10-01`, 30),
  );
  const moved2028 = [changedYear(2028, '2028-10-01', 30)];
  const overNewYear = [changedYear(2028, '2028-12-20', 30)];

  it.each([
    ['to 30 October', moved2028, season('2028-10-30', 3, 'once'), true],
    ['the day after', moved2028, season('2028-10-31', 3, 'once'), false],
    ['July 2028 is free', moved2028, season('2028-07-10', 3, 'once'), false],
    ['July 2029 follows the rule', moved2028, season('2029-07-10', 3, 'once'), true],
    ['on the last day, past New Year', overNewYear, season('2029-01-18', 1, 'once'), true],
    ['the day after, past New Year', overNewYear, season('2029-01-19', 1, 'once'), false],
    [
      'moved before the first year',
      [changedYear(2027, '2026-12-20', 10)],
      season('2026-12-25', 2, 'once'),
      true,
    ],
    ['first in 2037', tenToOctober, season('2027-07-10', 3, 'yearly'), true],
  ])('compares changed seasons in both orders: %s', (_name, changes, other, shared) => {
    const changed = summer(changes);
    const errors = shared ? OVERLAPS : [];
    expect(checkCalendarDay(changed.input, null, [other.stored], changed.stored)).toEqual(errors);
    expect(checkCalendarDay(other.input, null, [changed.stored])).toEqual(errors);
  });

  it('lets a changed Ramadan share days with a season, in both directions', () => {
    const changes = [changedYear(1448, '2027-02-09', 30)];
    const long = season('2027-01-01', 90, 'yearly');
    const ramadan: CalendarDayInput = {
      kind: 'seasonal_hours',
      nameAr: 'رمضان',
      nameEn: 'Ramadan',
      startDate: '2027-02-08',
      lengthDays: 30,
      repeats: 'yearly',
      hours: { start: '10:00', end: '16:00' },
    };
    const stored = { ...RAMADAN, changedYears: changes };
    expect(checkCalendarDay(ramadan, 'ramadan', [long.stored], stored)).toEqual([]);
    expect(checkCalendarDay(long.input, null, [{ ...RAMADAN, changedYears: changes }])).toEqual([]);
  });

  it('judges nothing about changed years while the start date is refused', () => {
    const stored = storedAs(holiday('2027-05-10'), [changedYear(2027, '2028-05-01')]);
    expect(checkCalendarDay(holiday('0001-01-01'), null, [], stored)).toEqual(invalid('startDate'));
  });
});

describe('checkChangedYear', () => {
  // 730 days from 2027-01-02 of 2028 end on 2028-12-31; one more reaches 1 January 2029.
  it.each([
    [730, []],
    [731, OVERLAPS],
  ])('lets one year of 1 January run for %i days from 2027-01-02', (lengthDays, errors) => {
    const newYear: CalendarDay = {
      kind: 'holiday',
      builtIn: null,
      startDate: '2027-01-01',
      lengthDays: 1,
      repeats: 'yearly',
      changedYears: [],
    };
    const endDate = lengthDays === 730 ? '2028-12-31' : '2029-01-01';
    const asked = { repeatYear: 2028, startDate: '2027-01-02', endDate, changed: true };

    expect(checkChangedYear(newYear, asked, [])).toEqual(errors);
  });

  /*
   * The Eid al-Fitr from 2027-03-09, 4 days. By the rule: 1447 is 2026-03-20 to 23, 1449 is
   * 2028-02-26 to 29, 1454 is 2033-01-03 to 06, and 1455 is 2033-12-23 to 26.
   */
  const eid = (changedYears: ChangedYear[] = []): CalendarDay => ({
    kind: 'holiday',
    builtIn: 'eid_al_fitr',
    startDate: '2027-03-09',
    lengthDays: 4,
    repeats: 'yearly',
    changedYears,
  });
  /** A period of one year, both of its dates typed. */
  const period = (repeatYear: number, startDate: string, endDate: string) => ({
    repeatYear,
    startDate,
    endDate,
    changed: true,
  });
  const OUTSIDE = invalid('startDate');

  it.each([
    [period(1448, '2027-03-10', '2027-03-13'), [], 'a day later'],
    [period(1448, '2027-03-08', '2027-03-12'), [], 'before the entry its own first date'],
    [period(1448, '2026-03-24', '2026-03-24'), [], 'the day after 1447 would have ended'],
    [period(1448, '2026-03-23', '2026-03-23'), OVERLAPS, 'the last day of 1447'],
    [period(1448, '2028-02-24', '2028-02-25'), [], 'ends the day before 1449'],
    [period(1448, '2028-02-24', '2028-02-26'), OVERLAPS, 'ends on the first day of 1449'],
    [period(1448, '2028-03-05', '2028-03-05'), OVERLAPS, 'past 1449, with no shared day'],
    [period(1454, '2033-12-22', '2033-12-22'), [], 'the day before 1455'],
    [period(1454, '2033-12-23', '2033-12-23'), OVERLAPS, 'the first day of 1455'],
    [period(1455, '2033-01-07', '2033-01-07'), [], 'the day after 1454'],
    [period(1455, '2033-01-06', '2033-01-06'), OVERLAPS, 'the last day of 1454'],
    [period(1448, '1969-12-31', '1969-12-31'), OUTSIDE, 'before 1970'],
    [period(1448, '2201-01-01', '2201-01-01'), OUTSIDE, 'after 2200'],
  ])('%o against the rule: %j (%s)', (asked, errors) => {
    expect(checkChangedYear(eid(), asked, [])).toEqual(errors);
  });

  it.each([
    [period(1448, '2028-02-20', '2028-02-20'), OVERLAPS],
    [period(1448, '2028-02-19', '2028-02-19'), []],
  ])('takes a changed neighbour as it is: %o', (asked, errors) => {
    const day = eid([changedYear(1449, '2028-02-20', 4)]);
    expect(checkChangedYear(day, asked, [])).toEqual(errors);
  });

  const summerHours: CalendarDay = {
    kind: 'seasonal_hours',
    builtIn: null,
    startDate: '2027-07-01',
    lengthDays: 62,
    repeats: 'yearly',
    hours: HOURS,
    changedYears: [],
  };

  it.each([
    [period(2028, '2028-09-15', '2028-10-09'), '2028-10-10', [], '25 days, to 9 October'],
    [period(2028, '2028-09-15', '2028-10-14'), '2028-10-10', OVERLAPS, '30 days, to 14 October'],
    [period(2028, '2028-12-20', '2029-01-18'), '2029-01-10', OVERLAPS, 'past New Year'],
  ])('keeps a season off another season: %o from %s %j (%s)', (asked, otherStart, errors) => {
    const other = season(otherStart, 5, 'once').stored;
    expect(checkChangedYear(summerHours, asked, [other])).toEqual(errors);
  });

  it('lets Ramadan move over a season, and a holiday onto one', () => {
    const long = season('2027-01-01', 90, 'yearly').stored;

    expect(checkChangedYear(RAMADAN, period(1448, '2027-02-09', '2027-03-10'), [long])).toEqual([]);
    expect(checkChangedYear(eid(), period(1448, '2027-03-10', '2027-03-13'), [long])).toEqual([]);
  });

  it('does not count Ramadan or a holiday against a season', () => {
    const others = [RAMADAN, eid()];
    expect(checkChangedYear(summerHours, period(2027, '2027-03-01', '2027-03-20'), others)).toEqual(
      [],
    );
  });
});
