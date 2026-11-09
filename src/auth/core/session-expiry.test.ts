import { describe, expect, it } from 'vitest';
import { isSessionAlive } from './session-expiry.ts';

const LOGIN = new Date('2026-11-08T07:00:00Z'); // 10:00 Riyadh
const plus = (from: Date, minutes: number, seconds = 0) =>
  new Date(from.getTime() + minutes * 60_000 + seconds * 1000);

describe('isSessionAlive: 30 minutes idle', () => {
  const session = { createdAt: LOGIN, lastSeenAt: LOGIN };

  it('is alive one second before 30 minutes idle', () => {
    expect(isSessionAlive(session, plus(LOGIN, 29, 59))).toBe(true);
  });

  it('is dead at exactly 30 minutes idle', () => {
    expect(isSessionAlive(session, plus(LOGIN, 30))).toBe(false);
  });

  it('counts idle time from the last use, not from login', () => {
    const usedAt1020 = { createdAt: LOGIN, lastSeenAt: plus(LOGIN, 20) };

    expect(isSessionAlive(usedAt1020, plus(LOGIN, 41))).toBe(true);
  });
});

describe('isSessionAlive: 12 hours in total', () => {
  const twelveHours = 12 * 60;

  it('is alive one second before 12 hours, when used just before', () => {
    const session = { createdAt: LOGIN, lastSeenAt: plus(LOGIN, twelveHours - 1) };

    expect(isSessionAlive(session, plus(LOGIN, twelveHours - 1, 59))).toBe(true);
  });

  it('is dead at exactly 12 hours, even when used a minute ago', () => {
    const session = { createdAt: LOGIN, lastSeenAt: plus(LOGIN, twelveHours - 1) };

    expect(isSessionAlive(session, plus(LOGIN, twelveHours))).toBe(false);
  });

  it('ends a session used every 20 minutes all day at the 12-hour mark', () => {
    for (let minute = 20; minute < twelveHours; minute += 20) {
      const session = { createdAt: LOGIN, lastSeenAt: plus(LOGIN, minute - 20) };
      expect(isSessionAlive(session, plus(LOGIN, minute))).toBe(true);
    }
    const lastUse = { createdAt: LOGIN, lastSeenAt: plus(LOGIN, twelveHours - 20) };
    expect(isSessionAlive(lastUse, plus(LOGIN, twelveHours))).toBe(false);
  });
});
