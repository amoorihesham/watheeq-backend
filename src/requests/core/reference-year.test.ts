import { describe, expect, it } from 'vitest';
import { referenceYear } from './reference-year.ts';

describe('referenceYear', () => {
  it('uses the Riyadh year, not the UTC year, at the turn of the year', () => {
    expect(referenceYear(new Date('2026-12-31T20:59:59Z'))).toBe(2026); // 23:59:59 in Riyadh
    expect(referenceYear(new Date('2026-12-31T21:00:00Z'))).toBe(2027); // 00:00:00 in Riyadh
  });

  it('is the same year mid-year', () => {
    expect(referenceYear(new Date('2026-11-08T07:00:00Z'))).toBe(2026);
  });
});
