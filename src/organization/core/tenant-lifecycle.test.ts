import { describe, expect, it } from 'vitest';
import {
  addDays,
  deletesOnOf,
  deletionOverdueFrom,
  deriveTenantLifecycle,
  readOnlyUntilOf,
  readOnlyWindowEndDates,
  reminderDueEndDates,
  riyadhDate,
  type TenantFacts,
  tenantAccessAt,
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

describe('deletesOnOf', () => {
  it('is the deletion day, and agrees with the lifecycle', () => {
    expect(deletesOnOf('2026-12-01')).toBe('2026-12-29');
    expect(deletesOnOf('2026-12-20')).toBe('2027-01-17');
  });
});

describe('deletionOverdueFrom', () => {
  it('is 00:00 Riyadh once the promised days after the end date are over', () => {
    expect(deletionOverdueFrom('2026-12-01').toISOString()).toBe('2026-12-30T21:00:00.000Z');
    expect(deletionOverdueFrom('2026-12-20').toISOString()).toBe('2027-01-18T21:00:00.000Z');
  });
});

describe('reminderDueEndDates', () => {
  it('holds the end dates now in their reminder days', () => {
    // For end date 2026-12-01 the reminder starts on 2026-12-22; 2026-12-28 is the last read-only day.
    expect(reminderDueEndDates('2026-12-22')).toEqual({ from: '2026-11-25', to: '2026-12-01' });
    expect(reminderDueEndDates('2026-12-28').from).toBe('2026-12-01');
    expect(reminderDueEndDates('2026-12-21').to).toBe('2026-11-30');
  });
});

describe('readOnlyUntilOf', () => {
  it('is the last read-only day', () => {
    expect(readOnlyUntilOf('2026-12-01')).toBe('2026-12-28');
    expect(readOnlyUntilOf('2026-12-20')).toBe('2027-01-16');
  });
});

describe('deriveTenantLifecycle around Riyadh midnight', () => {
  // End date 2026-12-01 is day 1; 2026-12-28 is the last read-only day, 2026-12-29 the deletion day.
  const cases: [string, string, string, number | null][] = [
    ['the last second before day 1', '2026-11-30T20:59:59Z', 'ready', null],
    ['00:00 Riyadh of day 1', '2026-11-30T21:00:00Z', 'read_only', 1],
    ['day 1 late evening', '2026-12-01T20:59:59Z', 'read_only', 1],
    ['day 2 at 00:00', '2026-12-01T21:00:00Z', 'read_only', 2],
    ['the last read-only day at 23:59', '2026-12-28T20:59:00Z', 'read_only', 28],
    ['the deletion day at 00:00', '2026-12-28T21:00:00Z', 'deleting', 29],
    ['the day after the deletion day', '2026-12-29T21:00:00Z', 'deleting', 30],
    ['two days after the deletion day with no run done', '2026-12-30T21:00:00Z', 'deleting', 31],
  ];
  it.each(cases)('%s', (_name, instant, state, day) => {
    expect(deriveTenantLifecycle(ended(), new Date(instant))).toEqual({
      state,
      day,
      readOnlyUntil: '2026-12-28',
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
      readOnlyUntil: null,
      deletesOn: null,
    });
  });

  it('puts the last read-only day and the deletion day right across a year end', () => {
    const facts = ended({ endsOn: '2026-12-20' });
    expect(deriveTenantLifecycle(facts, now)).toMatchObject({
      readOnlyUntil: '2027-01-16',
      deletesOn: '2027-01-17',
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

describe('tenantAccessAt', () => {
  // End date 2026-12-01: day 1 starts 2026-11-30T21:00Z, the deletion day 2026-12-28T21:00Z.
  const cases: [string, Partial<TenantFacts>, string, string][] = [
    ['no end, not suspended', { endsOn: null }, '2026-12-01T00:00:00Z', 'open'],
    ['suspended, no end', { endsOn: null, suspended: true }, '2026-12-01T00:00:00Z', 'suspended'],
    ['end set for later', {}, '2026-11-30T20:59:59Z', 'open'],
    ['end set for later, suspended', { suspended: true }, '2026-11-30T20:59:59Z', 'suspended'],
    ['day 1', {}, '2026-11-30T21:00:00Z', 'read_only'],
    ['day 1, suspended too: ended wins', { suspended: true }, '2026-11-30T21:00:00Z', 'read_only'],
    ['the last read-only day at 23:59', {}, '2026-12-28T20:59:00Z', 'read_only'],
    ['the deletion day at 00:00', {}, '2026-12-28T21:00:00Z', 'closed'],
    ['the deletion day, suspended too', { suspended: true }, '2026-12-28T21:00:00Z', 'closed'],
    ['deleted', { deletedAt: new Date('2026-12-29T00:00:00Z') }, '2026-12-30T00:00:00Z', 'closed'],
  ];
  it.each(cases)('%s', (_name, over, at, expected) => {
    const { ready: _ready, ...facts } = ended(over);
    expect(tenantAccessAt(facts, new Date(at))).toBe(expected);
  });
});

describe('readOnlyWindowEndDates', () => {
  it('is the end dates whose read-only window holds the date', () => {
    expect(readOnlyWindowEndDates('2026-12-29')).toEqual({ from: '2026-12-02', to: '2026-12-29' });
    // End date 2026-12-01: its last read-only day is 2026-12-28, its deletion day 2026-12-29.
    expect(readOnlyWindowEndDates('2026-12-28').from).toBe('2026-12-01');
    expect(readOnlyWindowEndDates('2026-12-29').from > '2026-12-01').toBe(true);
    expect(readOnlyWindowEndDates('2027-01-05')).toEqual({ from: '2026-12-09', to: '2027-01-05' });
  });
});
