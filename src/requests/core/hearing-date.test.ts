import { describe, expect, it } from 'vitest';
import { isPastHearingDate, riyadhToday } from './hearing-date.ts';

describe('riyadhToday', () => {
  it('reads the Riyadh date, not the UTC one, late in the UTC evening', () => {
    expect(riyadhToday(new Date('2026-11-08T21:00:00Z'))).toBe('2026-11-09');
    expect(riyadhToday(new Date('2026-11-08T20:59:59Z'))).toBe('2026-11-08');
  });

  it('pads single-digit months and days', () => {
    expect(riyadhToday(new Date('2026-03-04T07:00:00Z'))).toBe('2026-03-04');
  });
});

describe('isPastHearingDate', () => {
  const at = new Date('2026-11-08T21:30:00Z'); // 00:30 on the 9th in Riyadh

  it('allows today and later', () => {
    expect(isPastHearingDate('2026-11-09', at)).toBe(false);
    expect(isPastHearingDate('2027-01-01', at)).toBe(false);
  });

  it('refuses yesterday in Riyadh, even though it is still today in UTC', () => {
    expect(isPastHearingDate('2026-11-08', at)).toBe(true);
  });
});
