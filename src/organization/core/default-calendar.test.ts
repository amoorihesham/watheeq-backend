import { describe, expect, it } from 'vitest';
import { DEFAULT_CALENDAR } from './default-calendar.ts';

describe('DEFAULT_CALENDAR', () => {
  it('has the FR-1.2 time zone, work week, and working hours', () => {
    expect(DEFAULT_CALENDAR).toEqual({
      timeZone: 'Asia/Riyadh',
      workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
      workingHours: { start: '08:00', end: '17:00' },
    });
  });
});
