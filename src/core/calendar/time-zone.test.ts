import { describe, expect, it } from 'vitest';
import { dateIn, isTimeZone } from './time-zone.ts';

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

describe('dateIn', () => {
  it.each([
    ['Asia/Riyadh', '2027-03-13'],
    ['Europe/London', '2027-03-12'],
  ])('gives the date in %s', (timeZone, expected) => {
    expect(dateIn(timeZone, new Date('2027-03-12T22:00:00Z'))).toBe(expected);
  });
});
