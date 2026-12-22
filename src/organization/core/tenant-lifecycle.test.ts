import { describe, expect, it } from 'vitest';
import {
  addDays,
  deriveTenantLifecycle,
  riyadhDate,
  type TenantFacts,
} from './tenant-lifecycle.ts';

const base: TenantFacts = { ready: true, suspended: false, endsOn: null, deletedAt: null };
const ended = (over: Partial<TenantFacts> = {}): TenantFacts => ({
  ...base,
  endsOn: '2026-12-01',
  ...over,
});

describe('riyadhDate', () => {
  it('turns over at 21:00 UTC', () => {
    expect(riyadhDate(new Date('2026-12-01T20:59:59Z'))).toBe('2026-12-01');
    expect(riyadhDate(new Date('2026-12-01T21:00:00Z'))).toBe('2026-12-02');
  });
});

describe('addDays', () => {
  it('crosses month and year ends', () => {
    expect(addDays('2026-12-01', 28)).toBe('2026-12-29');
    expect(addDays('2026-12-20', 28)).toBe('2027-01-17');
  });
});

describe('deriveTenantLifecycle around Riyadh midnight', () => {
  // End date 2026-12-01 is day 1; day 28 is 2026-12-28; day 29 is 2026-12-29 (deletesOn).
  const cases: [string, string, string, number | null][] = [
    ['the last second before day 1', '2026-11-30T20:59:59Z', 'ready', null],
    ['00:00 Riyadh of day 1', '2026-11-30T21:00:00Z', 'read_only', 1],
    ['day 1 late evening', '2026-12-01T20:59:59Z', 'read_only', 1],
    ['day 2 at 00:00', '2026-12-01T21:00:00Z', 'read_only', 2],
    ['day 28 at 23:59', '2026-12-28T20:59:00Z', 'read_only', 28],
    ['day 29 at 00:00', '2026-12-28T21:00:00Z', 'deleting', 29],
    ['day 30', '2026-12-29T21:00:00Z', 'deleting', 30],
    ['day 31 with no run done', '2026-12-30T21:00:00Z', 'deleting', 31],
  ];
  it.each(cases)('%s', (_name, instant, state, day) => {
    expect(deriveTenantLifecycle(ended(), new Date(instant))).toEqual({
      state,
      day,
      deletesOn: '2026-12-29',
    });
  });
});

describe('deriveTenantLifecycle facts', () => {
  const now = new Date('2026-12-10T09:00:00Z');

  it('reads setting_up, ready, and suspended without an end', () => {
    expect(deriveTenantLifecycle({ ...base, ready: false }, now).state).toBe('setting_up');
    expect(deriveTenantLifecycle(base, now).state).toBe('ready');
    expect(deriveTenantLifecycle({ ...base, suspended: true }, now).state).toBe('suspended');
    expect(deriveTenantLifecycle(base, now)).toEqual({
      state: 'ready',
      day: null,
      deletesOn: null,
    });
  });

  it('reads read_only for a suspended tenant that has ended', () => {
    expect(deriveTenantLifecycle(ended({ suspended: true }), now).state).toBe('read_only');
  });

  it('reads suspended while the end has not started', () => {
    const facts = ended({ suspended: true, endsOn: '2026-12-20' });
    expect(deriveTenantLifecycle(facts, now).state).toBe('suspended');
    expect(deriveTenantLifecycle(ended({ endsOn: '2026-12-20' }), now).state).toBe('ready');
  });

  it('reads the other facts once the end is cancelled', () => {
    expect(deriveTenantLifecycle({ ...ended({ suspended: true }), endsOn: null }, now).state).toBe(
      'suspended',
    );
    expect(deriveTenantLifecycle({ ...ended({ ready: false }), endsOn: null }, now).state).toBe(
      'setting_up',
    );
  });

  it('reads deleted over everything', () => {
    const facts = ended({ suspended: true, deletedAt: new Date('2026-12-29T00:10:00Z') });
    expect(deriveTenantLifecycle(facts, new Date('2027-02-01T00:00:00Z')).state).toBe('deleted');
  });
});
