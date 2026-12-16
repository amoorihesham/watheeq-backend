/**
 * Reading the people an audit event names. An event stores IDs only (ADR 0005), so a list resolves
 * them at read time, and an erased person shows as erased in every event that named them. Each
 * feature owns its map of `action -> { stored key -> shown key }`; the reading is the same, so it
 * lives here (a second feature needed it).
 *
 * A key holding exactly one ID is listed as its shown name. A key that may be null (a section
 * without a manager) or holds a list of IDs (a section's handlers) is listed as
 * `{ shown, shape: 'nullable' | 'list' }`; the shape is read from the stored value, which must
 * match it. A nullable key marked
 * `optional` (one an older stored event never had) reads as null when missing; any other missing
 * key throws.
 */

export type PersonKey = string | { shown: string; shape: 'nullable' | 'list'; optional?: boolean };

export type PersonKeys = {
  readonly [action: string]: { readonly [stored: string]: PersonKey };
};

type EventLike = { id: string; action: string; data: unknown };

const shownOf = (key: PersonKey) => (typeof key === 'string' ? key : key.shown);
const isOptional = (key: PersonKey) => typeof key !== 'string' && key.optional === true;
const shapeOf = (key: PersonKey) => (typeof key === 'string' ? 'one' : key.shape);

/** The person IDs an event's `data` holds, read through `keys`; throws when a listed key is missing. */
export function personIdsIn(keys: PersonKeys, row: EventLike): string[] {
  const stored = keys[row.action];
  if (!stored) return [];
  const data = row.data as { [key: string]: unknown };
  return Object.entries(stored).flatMap(([key, spec]) => {
    const value = data[key];
    const shape = shapeOf(spec);
    if (shape === 'nullable' && (value === null || (value === undefined && isOptional(spec)))) {
      return [];
    }
    if (shape === 'list') {
      if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) {
        throw new Error(`Audit event ${row.id} has no ${key}`);
      }
      return value as string[];
    }
    if (typeof value !== 'string') throw new Error(`Audit event ${row.id} has no ${key}`);
    return [value];
  });
}

/** The event's `data` as the reply shows it: each person key renamed and resolved. */
export function dataFor<Person>(
  keys: PersonKeys,
  row: EventLike,
  personRef: (id: string) => Person,
) {
  const stored = keys[row.action];
  if (!stored) return row.data;
  const data = row.data as { [key: string]: unknown };
  // A nullable key an older event never stored (`previousGcId` before T10) is shown as null.
  const missing = Object.entries(stored).flatMap(([key, spec]) =>
    isOptional(spec) && !(key in data) ? [[shownOf(spec), null] as const] : [],
  );
  return Object.fromEntries([
    ...missing,
    ...Object.entries(data).map(([key, value]) => {
      const spec = stored[key];
      if (spec === undefined) return [key, value];
      const shape = shapeOf(spec);
      if (shape === 'nullable' && value === null) return [shownOf(spec), null];
      if (shape === 'list') return [shownOf(spec), (value as string[]).map(personRef)];
      return [shownOf(spec), personRef(value as string)];
    }),
  ]);
}
