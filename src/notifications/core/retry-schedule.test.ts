import { describe, expect, it } from 'vitest';
import { afterFailure, MAX_ATTEMPTS } from './retry-schedule.ts';

const FAILED_AT = new Date('2026-11-08T07:00:00Z');
const minutesLater = (minutes: number) => new Date(FAILED_AT.getTime() + minutes * 60_000);

describe('afterFailure', () => {
  // Written out by hand, not derived from the schedule: 1 min, 5 min, 15 min, 1 h, 3 h, 6 h, 12 h.
  it.each([
    [1, 1],
    [2, 5],
    [3, 15],
    [4, 60],
    [5, 180],
    [6, 360],
    [7, 720],
  ])('after failed attempt %i it retries %i minutes later', (attempts, minutes) => {
    expect(afterFailure(attempts, FAILED_AT)).toEqual({ kind: 'retry', at: minutesLater(minutes) });
  });

  it('gives up after the 8th failed attempt', () => {
    expect(MAX_ATTEMPTS).toBe(8);
    expect(afterFailure(8, FAILED_AT)).toEqual({ kind: 'give_up' });
  });
});
