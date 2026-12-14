import { describe, expect, it } from 'vitest';
import {
  type SectionEvent,
  type SectionValues,
  sectionCreated,
  sectionDeleted,
  sectionUpdated,
} from './section-events.ts';

const SECTION = '0190a000-0000-7000-8000-0000000000c1';
const OTHER = '0190a000-0000-7000-8000-0000000000c2';
const MONA = '0190a000-0000-7000-8000-0000000000a1';
const ALI = '0190a000-0000-7000-8000-0000000000a2';
const SARA = '0190a000-0000-7000-8000-0000000000b1';
const OMAR = '0190a000-0000-7000-8000-0000000000b2';

const before: SectionValues = {
  id: SECTION,
  name: 'Commercial',
  managerId: MONA,
  handlerIds: [OMAR, SARA],
};
const after: SectionValues = {
  id: SECTION,
  name: 'Commercial and Disputes',
  managerId: ALI,
  handlerIds: [SARA],
};
const managerless: SectionValues = { ...before, managerId: null, handlerIds: [] };

const BUILT: { name: string; event: SectionEvent }[] = [
  { name: 'section.created', event: sectionCreated(before) },
  { name: 'section.created (no handlers)', event: sectionCreated(managerless) },
  { name: 'section.deleted (no manager)', event: sectionDeleted(managerless) },
  { name: 'section.updated', event: sectionUpdated(before, after) },
  { name: 'section.updated (manager lost, then named)', event: sectionUpdated(managerless, after) },
];

const TABLE: [string, SectionEvent][] = [
  [
    'section.created',
    {
      action: 'section.created',
      targetType: 'section',
      targetId: SECTION,
      data: { name: 'Commercial', manager: MONA, handlers: [SARA, OMAR] },
    },
  ],
  [
    'section.created (no handlers)',
    {
      action: 'section.created',
      targetType: 'section',
      targetId: SECTION,
      data: { name: 'Commercial', manager: null, handlers: [] },
    },
  ],
  [
    'section.deleted (no manager)',
    {
      action: 'section.deleted',
      targetType: 'section',
      targetId: SECTION,
      data: { name: 'Commercial', manager: null, handlers: [] },
    },
  ],
  [
    'section.updated',
    {
      action: 'section.updated',
      targetType: 'section',
      targetId: SECTION,
      data: {
        fromName: 'Commercial',
        toName: 'Commercial and Disputes',
        fromManager: MONA,
        toManager: ALI,
        fromHandlers: [SARA, OMAR],
        toHandlers: [SARA],
      },
    },
  ],
  [
    'section.updated (manager lost, then named)',
    {
      action: 'section.updated',
      targetType: 'section',
      targetId: SECTION,
      data: {
        fromName: 'Commercial',
        toName: 'Commercial and Disputes',
        fromManager: null,
        toManager: ALI,
        fromHandlers: [],
        toHandlers: [SARA],
      },
    },
  ],
];

describe('section events', () => {
  it.each(TABLE.map(([name], i) => [name, i] as const))(
    '%s writes exactly the contract keys',
    (_name, i) => {
      expect(BUILT[i]?.event).toEqual(TABLE[i]?.[1]);
    },
  );

  it('stores handlers sorted, so the same set in another order is no change', () => {
    const a = sectionUpdated(before, { ...before, handlerIds: [SARA, OMAR] });
    expect(a.data.fromHandlers).toEqual(a.data.toHandlers);
  });

  it('does not reorder its input', () => {
    const ids = [OMAR, SARA];
    sectionCreated({ ...before, handlerIds: ids });
    expect(ids).toEqual([OMAR, SARA]);
  });

  it('refuses to compare two different sections', () => {
    expect(() => sectionUpdated(before, { ...after, id: OTHER })).toThrow();
  });

  describe('every value is an ID, a code, null, or the section name', () => {
    const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    const NAMES = new Set(['Commercial', 'Commercial and Disputes']);
    const isAllowed = (key: string, value: unknown): boolean => {
      if (value === null) return true;
      if (Array.isArray(value)) {
        return (
          /Handlers$|^handlers$/.test(key) &&
          value.every((v) => typeof v === 'string' && ID.test(v))
        );
      }
      if (typeof value !== 'string') return false;
      if (key === 'name' || key.endsWith('Name')) return NAMES.has(value);
      if (key === 'manager' || key.endsWith('Manager')) return ID.test(value);
      return false;
    };

    it('holds for every builder, after seeing all five', () => {
      expect(BUILT).toHaveLength(5);
      expect(new Set(BUILT.map((b) => b.event.action))).toEqual(
        new Set(['section.created', 'section.updated', 'section.deleted']),
      );
      for (const { name, event } of BUILT) {
        for (const [key, value] of Object.entries(event.data)) {
          expect(isAllowed(key, value), `${name}.${key} = ${JSON.stringify(value)}`).toBe(true);
        }
      }
    });

    it('catches a person written as a name or an email, and a number', () => {
      expect(isAllowed('manager', 'Mona Ali')).toBe(false);
      expect(isAllowed('toManager', 'mona@acme.sa')).toBe(false);
      expect(isAllowed('handlers', ['sara@acme.sa'])).toBe(false);
      expect(isAllowed('fromHandlers', [1])).toBe(false);
      expect(isAllowed('handlers', 3)).toBe(false);
    });
  });
});
