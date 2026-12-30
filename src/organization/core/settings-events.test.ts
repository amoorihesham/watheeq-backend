import { describe, expect, it } from 'vitest';
import {
  type CalendarDayValues,
  type CalendarSettings,
  calendarDayAdded,
  calendarDayRemoved,
  calendarDayUpdated,
  calendarDayYearChanged,
  calendarDayYearReset,
  calendarUpdated,
  emailDomainAdded,
  emailDomainRemoved,
  type SettingsEvent,
  type SlaPolicyValues,
  slaPolicyUpdated,
} from './settings-events.ts';

const TENANT = '0190a000-0000-7000-8000-000000000001';
const DOMAIN_ID = '0190a000-0000-7000-8000-0000000000d1';
const DAY_ID = '0190a000-0000-7000-8000-0000000000d2';

const weekBefore: CalendarSettings = {
  timeZone: 'Asia/Riyadh',
  workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
  workingHours: { start: '08:00', end: '17:00' },
};
const weekAfter: CalendarSettings = {
  timeZone: 'Asia/Dubai',
  workDays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
  workingHours: { start: '09:00', end: '16:30' },
};

const holiday: CalendarDayValues = {
  id: DAY_ID,
  builtIn: 'eid_al_fitr',
  kind: 'holiday',
  nameAr: 'عيد الفطر',
  nameEn: 'Company anniversary',
  startDate: '2027-03-10',
  lengthDays: 4,
  repeats: 'once',
  hours: null,
};
const ramadan: CalendarDayValues = {
  id: DAY_ID,
  builtIn: 'ramadan',
  kind: 'seasonal_hours',
  nameAr: 'رمضان',
  nameEn: 'Ramadan',
  startDate: '2027-02-08',
  lengthDays: 30,
  repeats: 'yearly',
  hours: { start: '10:00', end: '16:00' },
};

const policyBefore: SlaPolicyValues = {
  serviceType: 'contract_review',
  priority: 'normal',
  slaWorkingDays: 5,
  noticeWorkingHours: 8,
};
const policyAfter: SlaPolicyValues = { ...policyBefore, slaWorkingDays: 3, noticeWorkingHours: 6 };

/** The Eid al-Fitr of 1448 as the rule gives it, and moved by a day. */
const expectedEid = { startDate: '2027-03-09', lengthDays: 4 };
const movedEid = { startDate: '2027-03-10', lengthDays: 3 };

/** Every builder, in the order of the table below, with the inputs its row is built from. */
const BUILT: { name: string; event: SettingsEvent }[] = [
  { name: 'email_domain.added', event: emailDomainAdded({ id: DOMAIN_ID, domain: 'acme.sa' }) },
  { name: 'email_domain.removed', event: emailDomainRemoved({ id: DOMAIN_ID, domain: 'acme.sa' }) },
  { name: 'calendar.updated', event: calendarUpdated(TENANT, weekBefore, weekAfter) },
  { name: 'calendar_day.added', event: calendarDayAdded(holiday) },
  { name: 'calendar_day.removed', event: calendarDayRemoved(ramadan) },
  { name: 'calendar_day.updated', event: calendarDayUpdated(ramadan, holiday, [1448, 1455]) },
  {
    name: 'calendar_day.year_changed',
    event: calendarDayYearChanged(holiday, 1448, expectedEid, movedEid),
  },
  {
    name: 'calendar_day.year_reset',
    event: calendarDayYearReset(holiday, 1448, movedEid, expectedEid),
  },
  { name: 'sla_policy.updated', event: slaPolicyUpdated(TENANT, policyBefore, policyAfter) },
];

const TABLE: [string, SettingsEvent][] = [
  [
    'email_domain.added',
    {
      action: 'email_domain.added',
      targetType: 'email_domain',
      targetId: DOMAIN_ID,
      data: { domain: 'acme.sa' },
    },
  ],
  [
    'email_domain.removed',
    {
      action: 'email_domain.removed',
      targetType: 'email_domain',
      targetId: DOMAIN_ID,
      data: { domain: 'acme.sa' },
    },
  ],
  [
    'calendar.updated',
    {
      action: 'calendar.updated',
      targetType: 'calendar',
      targetId: TENANT,
      data: {
        fromTimezone: 'Asia/Riyadh',
        toTimezone: 'Asia/Dubai',
        fromWorkDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
        toWorkDays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
        fromStartTime: '08:00',
        toStartTime: '09:00',
        fromEndTime: '17:00',
        toEndTime: '16:30',
      },
    },
  ],
  [
    'calendar_day.added (a holiday has null times)',
    {
      action: 'calendar_day.added',
      targetType: 'calendar_day',
      targetId: DAY_ID,
      data: {
        kind: 'holiday',
        builtIn: 'eid_al_fitr',
        repeats: 'once',
        startDate: '2027-03-10',
        lengthDays: 4,
        startTime: null,
        endTime: null,
      },
    },
  ],
  [
    'calendar_day.removed (seasonal hours keep their times)',
    {
      action: 'calendar_day.removed',
      targetType: 'calendar_day',
      targetId: DAY_ID,
      data: {
        kind: 'seasonal_hours',
        builtIn: 'ramadan',
        repeats: 'yearly',
        startDate: '2027-02-08',
        lengthDays: 30,
        startTime: '10:00',
        endTime: '16:00',
      },
    },
  ],
  [
    'calendar_day.updated (seasonal hours to holiday: old times kept, new times null)',
    {
      action: 'calendar_day.updated',
      targetType: 'calendar_day',
      targetId: DAY_ID,
      data: {
        builtIn: 'eid_al_fitr',
        fromKind: 'seasonal_hours',
        toKind: 'holiday',
        fromRepeats: 'yearly',
        toRepeats: 'once',
        fromStartDate: '2027-02-08',
        toStartDate: '2027-03-10',
        fromLengthDays: 30,
        toLengthDays: 4,
        fromStartTime: '10:00',
        toStartTime: null,
        fromEndTime: '16:00',
        toEndTime: null,
        namesChanged: true,
        droppedYears: [1448, 1455],
      },
    },
  ],
  [
    'calendar_day.year_changed',
    {
      action: 'calendar_day.year_changed',
      targetType: 'calendar_day',
      targetId: DAY_ID,
      data: {
        builtIn: 'eid_al_fitr',
        repeatYear: 1448,
        fromStartDate: '2027-03-09',
        toStartDate: '2027-03-10',
        fromLengthDays: 4,
        toLengthDays: 3,
      },
    },
  ],
  [
    'calendar_day.year_reset',
    {
      action: 'calendar_day.year_reset',
      targetType: 'calendar_day',
      targetId: DAY_ID,
      data: {
        builtIn: 'eid_al_fitr',
        repeatYear: 1448,
        fromStartDate: '2027-03-10',
        toStartDate: '2027-03-09',
        fromLengthDays: 3,
        toLengthDays: 4,
      },
    },
  ],
  [
    'sla_policy.updated',
    {
      action: 'sla_policy.updated',
      targetType: 'sla_policy',
      targetId: TENANT,
      data: {
        serviceType: 'contract_review',
        priority: 'normal',
        fromSlaWorkingDays: 5,
        toSlaWorkingDays: 3,
        fromNoticeWorkingHours: 8,
        toNoticeWorkingHours: 6,
      },
    },
  ],
];

describe('settings events', () => {
  it.each(TABLE.map(([name], i) => [name, i] as const))(
    '%s writes exactly the contract keys',
    (_name, i) => {
      expect(BUILT[i]?.event).toEqual(TABLE[i]?.[1]);
    },
  );

  it('builds the day events from the same shape on both sides', () => {
    expect(calendarDayUpdated(holiday, holiday, []).data).toMatchObject({
      fromStartTime: null,
      toStartTime: null,
    });
  });

  it('says that the names changed when either one did', () => {
    expect(calendarDayUpdated(holiday, holiday, []).data.namesChanged).toBe(false);
    expect(calendarDayUpdated(holiday, { ...holiday, nameAr: 'عيد' }, []).data.namesChanged).toBe(
      true,
    );
    expect(calendarDayUpdated(holiday, { ...holiday, nameEn: 'Eid' }, []).data.namesChanged).toBe(
      true,
    );
  });

  it('refuses to compare two different SLA policy rows', () => {
    expect(() =>
      slaPolicyUpdated(TENANT, policyBefore, { ...policyAfter, priority: 'urgent' }),
    ).toThrow();
  });

  describe('every value is a date, a time, a number, a boolean, a known code, or a domain', () => {
    const DATE = /^\d{4}-\d{2}-\d{2}$/;
    const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
    const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
    const ZONE = /^[A-Za-z_]+\/[A-Za-z_]+$/;
    const KNOWN = new Set([
      'holiday',
      'ramadan',
      'seasonal_hours',
      'once',
      'yearly',
      'eid_al_fitr',
      'normal',
      'urgent',
      'contract_review',
      'draft_contract',
      'legal_opinion',
      'investigation',
      'litigation_case',
      'sunday',
      'monday',
      'tuesday',
      'wednesday',
      'thursday',
      'friday',
      'saturday',
    ]);
    const isAllowed = (key: string, value: unknown): boolean => {
      if (value === null || typeof value === 'number' || typeof value === 'boolean') return true;
      if (Array.isArray(value)) {
        if (key === 'droppedYears') return value.every((v) => Number.isInteger(v));
        return value.every((v) => KNOWN.has(v));
      }
      if (typeof value !== 'string') return false;
      if (key === 'domain') return DOMAIN.test(value);
      if (key.endsWith('Timezone')) return ZONE.test(value);
      return DATE.test(value) || TIME.test(value) || KNOWN.has(value);
    };

    it('holds for every builder, after seeing all nine', () => {
      expect(BUILT.map((b) => b.name).sort()).toEqual(TABLE.map(([, e]) => e.action).sort());
      for (const { name, event } of BUILT) {
        for (const [key, value] of Object.entries(event.data)) {
          expect(isAllowed(key, value), `${name}.${key} = ${JSON.stringify(value)}`).toBe(true);
        }
      }
    });

    it('catches a value that is a name or an email', () => {
      expect(isAllowed('domain', 'sara@acme.sa')).toBe(false);
      expect(isAllowed('kind', 'Sara Ali')).toBe(false);
      for (const key of ['kind', 'builtIn', 'repeats', 'nameEn', 'label']) {
        expect(isAllowed(key, 'Company anniversary'), key).toBe(false);
      }
      expect(isAllowed('droppedYears', ['Sara Ali'])).toBe(false);
      expect(isAllowed('fromWorkDays', ['Sara Ali'])).toBe(false);
      expect(isAllowed('fromWorkDays', [1448])).toBe(false);
    });
  });
});
