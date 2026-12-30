import { describe, expect, it } from 'vitest';
import { isTimeZone } from './time-zone.ts';

describe('isTimeZone', () => {
  it.each([
    ['Asia/Riyadh', true],
    ['Asia/Dubai', true],
    ['Europe/London', true],
    ['UTC', true],
    ['Mars/Olympus', false],
    ['', false],
    [' Asia/Dubai', false],
    ['+03:00', false],
    ['-03:00', false],
    ['\u221203:00', false],
  ])('answers %j with %s', (name, expected) => {
    expect(isTimeZone(name)).toBe(expected);
  });
});
