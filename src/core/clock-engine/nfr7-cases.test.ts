import { describe, expect, it } from 'vitest';
import { type DeadlineCase, nfr7Cases } from './nfr7-cases.ts';

// These tests check the answer key for typos only. They never compute a deadline.

const RIYADH_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}\+03:00$/;
const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;

function riyadhParts(iso: string) {
  const local = new Date(Date.parse(iso) + RIYADH_OFFSET_MS);
  return {
    date: local.toISOString().slice(0, 10),
    weekday: local.getUTCDay(), // 0 Sunday ... 5 Friday, 6 Saturday
    minuteOfDay: local.getUTCHours() * 60 + local.getUTCMinutes(),
  };
}

function minutesOf(time: string) {
  const [hours, minutes] = time.split(':').map(Number);
  return Number(hours) * 60 + Number(minutes);
}

function inRamadan(c: DeadlineCase, date: string) {
  return c.calendar.ramadan.some((r) => r.from <= date && date <= r.to);
}

describe('NFR-7 answer key', () => {
  it('has at least 20 cases with unique ids', () => {
    expect(nfr7Cases.length).toBeGreaterThanOrEqual(20);
    expect(new Set(nfr7Cases.map((c) => c.id)).size).toBe(nfr7Cases.length);
  });

  it.each(nfr7Cases)('$id writes every time as a valid Riyadh time', (c) => {
    const times = [c.start, c.expectedDeadline, ...c.pauses.flatMap((p) => [p.from, p.to])];
    for (const t of times) {
      expect(t).toMatch(RIYADH_TIME);
      expect(Number.isNaN(Date.parse(t))).toBe(false);
    }
  });

  it.each(nfr7Cases)('$id has its deadline after its start, and pauses in order', (c) => {
    expect(Date.parse(c.expectedDeadline)).toBeGreaterThan(Date.parse(c.start));
    let previousEnd = Date.parse(c.start);
    for (const p of c.pauses) {
      expect(Date.parse(p.from)).toBeGreaterThanOrEqual(previousEnd);
      expect(Date.parse(p.to)).toBeGreaterThan(Date.parse(p.from));
      previousEnd = Date.parse(p.to);
    }
  });

  it.each(nfr7Cases)('$id has its deadline inside working hours of a working day', (c) => {
    const { date, weekday, minuteOfDay } = riyadhParts(c.expectedDeadline);
    expect(weekday === 5 || weekday === 6).toBe(false);
    expect(c.calendar.holidays).not.toContain(date);
    const hours = c.deadlineDayHours;
    const [open, close] = hours
      ? [minutesOf(hours.open), minutesOf(hours.close)]
      : inRamadan(c, date)
        ? [10 * 60, 16 * 60]
        : [8 * 60, 17 * 60];
    expect(minuteOfDay).toBeGreaterThan(open);
    expect(minuteOfDay).toBeLessThanOrEqual(close);
  });

  it('writes the hours of the deadline day on every case with entries', () => {
    const withEntries = nfr7Cases.filter((c) => c.calendar.entries);
    expect(withEntries.length).toBeGreaterThan(0);
    for (const c of withEntries) expect(c.deadlineDayHours, c.id).toBeDefined();
  });
});
