import { Refusal } from '../../core/refusal.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** The sort key of the last item shown, for lists ordered by a time. */
export type TimeKey = { at: Date; id: string };
/** The sort key of the last item shown, for lists ordered by a name (null when erased). */
export type NameKey = { name: string | null; id: string };

/**
 * A keyset cursor is opaque to the client: base64url of the list it belongs to (`o`) and the
 * last item's sort key. The list tag is inside it so a cursor from one list cannot be replayed
 * against another.
 */
function seal(fields: Record<string, string | null>): string {
  return Buffer.from(JSON.stringify(fields)).toString('base64url');
}

export function encodeTimeCursor(list: string, key: TimeKey): string {
  return seal({ o: list, at: key.at.toISOString(), id: key.id });
}

export function encodeNameCursor(list: string, key: NameKey): string {
  return seal({ o: list, n: key.name, id: key.id });
}

/** Every malformed cursor is the same field error, never a 500 from Postgres reading a bad UUID or date. */
function invalidCursor(): Refusal {
  return new Refusal('invalid', 'validation_failed', {
    errors: [{ field: 'cursor', code: 'invalid_value' }],
  });
}

/** Opens the envelope and checks the list tag and the ID; the caller checks the sort field. */
function open(cursor: string, list: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  if (typeof parsed !== 'object' || parsed === null) throw invalidCursor();
  const fields = parsed as Record<string, unknown>;
  if (fields.o !== list) throw invalidCursor();
  if (typeof fields.id !== 'string' || !UUID.test(fields.id)) throw invalidCursor();
  return fields;
}

/** Reads a cursor written by `encodeTimeCursor` for the same list; anything else is `cursor: invalid_value`. */
export function decodeTimeCursor(cursor: string, list: string): TimeKey {
  const { at, id } = open(cursor, list);
  if (typeof at !== 'string') throw invalidCursor();
  // Only the exact text the encoder writes: `new Date` also takes "2020" and years Postgres
  // refuses (22008), which would answer 500. Four-digit years only; the round trip rejects
  // impossible dates such as February 30.
  const instant = new Date(at);
  if (!ISO_INSTANT.test(at) || Number.isNaN(instant.getTime()) || instant.toISOString() !== at) {
    throw invalidCursor();
  }
  return { at: instant, id: id as string };
}

/** Reads a cursor written by `encodeNameCursor` for the same list; anything else is `cursor: invalid_value`. */
export function decodeNameCursor(cursor: string, list: string): NameKey {
  const { n, id } = open(cursor, list);
  if (n !== null && typeof n !== 'string') throw invalidCursor();
  return { name: n, id: id as string };
}
