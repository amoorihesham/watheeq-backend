import { describe, expect, it } from 'vitest';
import { checkCalendar } from './calendar-rules.ts';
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
