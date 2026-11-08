import { describe, expect, it } from 'vitest';
import { clockFor, fixedNow, systemNow } from './now.ts';

// Parsing WATHEEQ_NOW and refusing it in production are config's rules: see config.test.ts.

describe('clockFor', () => {
  it('uses the system clock when there is no pin', () => {
    expect(clockFor(null)).toBe(systemNow);
  });

  it('freezes time at the pin', () => {
    const now = clockFor(new Date('2026-11-08T10:00:00+03:00'));

    expect(now().toISOString()).toBe('2026-11-08T07:00:00.000Z');
  });
});

describe('fixedNow', () => {
  it('returns a fresh Date each call so callers cannot move the pinned clock', () => {
    const now = fixedNow(new Date('2026-11-08T07:00:00Z'));
    now().setFullYear(2000);

    expect(now().toISOString()).toBe('2026-11-08T07:00:00.000Z');
  });
});
