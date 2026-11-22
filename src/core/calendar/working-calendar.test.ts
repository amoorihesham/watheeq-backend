import { describe, expect, it } from 'vitest';
import { toWeekdays } from './working-calendar.ts';

describe('toWeekdays', () => {
  it('keeps the stored names in order', () => {
    expect(toWeekdays(['sunday', 'thursday'])).toEqual(['sunday', 'thursday']);
  });

  it('throws on a name that is not a weekday', () => {
    expect(() => toWeekdays(['sunday', 'Sunday'])).toThrow('Not a weekday: Sunday');
  });
});
