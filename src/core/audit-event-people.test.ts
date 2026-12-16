import { describe, expect, it } from 'vitest';
import { dataFor, type PersonKeys, personIdsIn } from './audit-event-people.ts';

const KEYS: PersonKeys = {
  'role.granted': { userId: 'user' },
  'request.reassigned': { fromHandlerId: 'fromHandler', toHandlerId: 'toHandler' },
  'section.created': {
    manager: { shown: 'manager', shape: 'nullable' },
    handlers: { shown: 'handlers', shape: 'list' },
  },
};
const ref = (id: string) => ({ id, name: `Name of ${id}`, erased: false });

describe('personIdsIn', () => {
  it.each([
    ['one key', { id: 'e1', action: 'role.granted', data: { userId: 'u1', role: 'gc' } }, ['u1']],
    [
      'two keys, in the map order',
      { id: 'e2', action: 'request.reassigned', data: { toHandlerId: 'h2', fromHandlerId: 'h1' } },
      ['h1', 'h2'],
    ],
    ['an action with no person', { id: 'e3', action: 'calendar.updated', data: { x: 1 } }, []],
  ])('%s', (_name, row, expected) => {
    expect(personIdsIn(KEYS, row)).toEqual(expected);
  });

  it('throws when a listed key is missing or not a string', () => {
    expect(() => personIdsIn(KEYS, { id: 'e4', action: 'role.granted', data: {} })).toThrow(
      'Audit event e4 has no userId',
    );
    expect(() =>
      personIdsIn(KEYS, { id: 'e5', action: 'role.granted', data: { userId: 7 } }),
    ).toThrow('Audit event e5 has no userId');
  });

  it.each([
    ['a manager and handlers', { manager: 'm1', handlers: ['h1', 'h2'] }, ['m1', 'h1', 'h2']],
    ['no manager', { manager: null, handlers: ['h1'] }, ['h1']],
    ['no handlers', { manager: 'm1', handlers: [] }, ['m1']],
  ])('reads a nullable and a list key: %s', (_name, data, expected) => {
    expect(personIdsIn(KEYS, { id: 'e7', action: 'section.created', data })).toEqual(expected);
  });

  it('throws when a list key is not a list of strings, or a nullable key is missing', () => {
    expect(() =>
      personIdsIn(KEYS, { id: 'e8', action: 'section.created', data: { manager: null } }),
    ).toThrow('Audit event e8 has no handlers');
    expect(() =>
      personIdsIn(KEYS, {
        id: 'e9',
        action: 'section.created',
        data: { manager: null, handlers: ['h1', 2] },
      }),
    ).toThrow('Audit event e9 has no handlers');
    expect(() =>
      personIdsIn(KEYS, { id: 'e10', action: 'section.created', data: { handlers: [] } }),
    ).toThrow('Audit event e10 has no manager');
  });

  it('reads a missing nullable key as null only when it is marked optional', () => {
    const keys = { 'x.y': { prev: { shown: 'prev', shape: 'nullable', optional: true } } } as const;

    expect(personIdsIn(keys, { id: 'e11', action: 'x.y', data: {} })).toEqual([]);
  });

  it('reads through the map it is given, not another feature', () => {
    const row = { id: 'e6', action: 'role.granted', data: { userId: 'u1' } };
    expect(personIdsIn({}, row)).toEqual([]);
  });
});

describe('dataFor', () => {
  it('renames and resolves each person key and keeps the others', () => {
    const row = {
      id: 'e1',
      action: 'request.reassigned',
      data: { fromHandlerId: 'h1', toHandlerId: 'h2', reason: 'leave' },
    };
    expect(dataFor(KEYS, row, ref)).toEqual({
      fromHandler: { id: 'h1', name: 'Name of h1', erased: false },
      toHandler: { id: 'h2', name: 'Name of h2', erased: false },
      reason: 'leave',
    });
  });

  it('resolves a nullable key to null and a list key to each person, in order', () => {
    const some = { name: 'Commercial', manager: 'm1', handlers: ['h2', 'h1'] };
    expect(dataFor(KEYS, { id: 'e3', action: 'section.created', data: some }, ref)).toEqual({
      name: 'Commercial',
      manager: { id: 'm1', name: 'Name of m1', erased: false },
      handlers: [
        { id: 'h2', name: 'Name of h2', erased: false },
        { id: 'h1', name: 'Name of h1', erased: false },
      ],
    });
    const none = { name: 'Commercial', manager: null, handlers: [] };
    expect(dataFor(KEYS, { id: 'e4', action: 'section.created', data: none }, ref)).toEqual({
      name: 'Commercial',
      manager: null,
      handlers: [],
    });
  });

  it('returns the data untouched for an action with no person', () => {
    const data = { days: 2 };
    expect(dataFor(KEYS, { id: 'e2', action: 'calendar.updated', data }, ref)).toBe(data);
  });
});
