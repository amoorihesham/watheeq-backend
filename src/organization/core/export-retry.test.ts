import { describe, expect, it } from 'vitest';
import { exportRetryMinutes } from './export-retry.ts';

describe('exportRetryMinutes', () => {
  it.each([
    [1, 1],
    [2, 5],
    [3, 15],
    [4, 60],
    [5, 60],
    [50, 60],
  ])('waits %i attempts -> %i minutes', (attempts, minutes) => {
    expect(exportRetryMinutes(attempts)).toBe(minutes);
  });
});
