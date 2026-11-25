import { describe, expect, it } from 'vitest';
import { Refusal } from '../../core/refusal.ts';
import {
  decodeNameCursor,
  decodeTimeCursor,
  encodeNameCursor,
  encodeTimeCursor,
} from './cursor.ts';

const ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const raw = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

function refusalOf(run: () => unknown) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(Refusal);
    return error as Refusal;
  }
  throw new Error('expected a refusal');
}

function expectInvalid(run: () => unknown) {
  const refusal = refusalOf(run);
  expect(refusal.kind).toBe('invalid');
  expect(refusal.code).toBe('validation_failed');
  expect(refusal.errors).toEqual([{ field: 'cursor', code: 'invalid_value' }]);
}

describe('time cursor', () => {
  const at = new Date('2026-03-04T05:06:07.890Z');

  it('round trips and keeps the wire format', () => {
    const cursor = encodeTimeCursor('newest', { at, id: ID });
    expect(JSON.parse(Buffer.from(cursor, 'base64url').toString())).toEqual({
      o: 'newest',
      at: '2026-03-04T05:06:07.890Z',
      id: ID,
    });
    expect(decodeTimeCursor(cursor, 'newest')).toEqual({ at, id: ID });
  });

  it.each([
    ['not base64 json', '!!!not-a-cursor'],
    ['json that is not an object', raw('text')],
    ['null', raw(null)],
    ['missing at', raw({ o: 'newest', id: ID })],
    ['bad date', raw({ o: 'newest', at: 'yesterday', id: ID })],
    ['a year Postgres refuses', raw({ o: 'newest', at: '-010000-01-01T00:00:00.000Z', id: ID })],
    ['a year past 9999', raw({ o: 'newest', at: '+010000-01-01T00:00:00.000Z', id: ID })],
    ['a loose date', raw({ o: 'newest', at: '2020', id: ID })],
    ['a date without milliseconds', raw({ o: 'newest', at: '2026-03-04T05:06:07Z', id: ID })],
    ['an impossible date', raw({ o: 'newest', at: '2026-02-30T05:06:07.890Z', id: ID })],
    ['bad id', raw({ o: 'newest', at: '2026-03-04T05:06:07.890Z', id: 'nope' })],
    ['id of the wrong type', raw({ o: 'newest', at: '2026-03-04T05:06:07.890Z', id: 7 })],
  ])('refuses %s', (_name, cursor) => {
    expectInvalid(() => decodeTimeCursor(cursor, 'newest'));
  });

  it('refuses a cursor from another list', () => {
    expectInvalid(() => decodeTimeCursor(encodeTimeCursor('deadline', { at, id: ID }), 'newest'));
  });

  it('refuses a name cursor', () => {
    expectInvalid(() =>
      decodeTimeCursor(encodeNameCursor('newest', { name: 'A', id: ID }), 'newest'),
    );
  });
});

describe('name cursor', () => {
  it('round trips a name and an erased name, and keeps the wire format', () => {
    const cursor = encodeNameCursor('users', { name: 'Layla', id: ID });
    expect(JSON.parse(Buffer.from(cursor, 'base64url').toString())).toEqual({
      o: 'users',
      n: 'Layla',
      id: ID,
    });
    expect(decodeNameCursor(cursor, 'users')).toEqual({ name: 'Layla', id: ID });
    expect(decodeNameCursor(encodeNameCursor('users', { name: null, id: ID }), 'users')).toEqual({
      name: null,
      id: ID,
    });
  });

  it.each([
    ['not base64 json', '%%%'],
    ['wrong shape', raw([1, 2])],
    ['name of the wrong type', raw({ o: 'users', n: 5, id: ID })],
    ['bad id', raw({ o: 'users', n: 'A', id: 'nope' })],
  ])('refuses %s', (_name, cursor) => {
    expectInvalid(() => decodeNameCursor(cursor, 'users'));
  });

  it('refuses a cursor from another list', () => {
    expectInvalid(() =>
      decodeNameCursor(encodeNameCursor('other', { name: 'A', id: ID }), 'users'),
    );
  });
});
