import { describe, expect, it } from 'vitest';
import { dataFor, type PersonKeys, personIdsIn } from './audit-event-people.ts';

const KEYS: PersonKeys = {
  'role.granted': { userId: 'user' },
  'request.reassigned': { fromHandlerId: 'fromHandler', toHandlerId: 'toHandler' },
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

  it('returns the data untouched for an action with no person', () => {
    const data = { days: 2 };
    expect(dataFor(KEYS, { id: 'e2', action: 'calendar.updated', data }, ref)).toBe(data);
  });
});
