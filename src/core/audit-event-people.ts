/**
 * Reading the people an audit event names. An event stores IDs only (ADR 0005), so a list resolves
 * them at read time, and an erased person shows as erased in every event that named them. Each
 * feature owns its map of `action -> { stored key -> shown key }`; the reading is the same, so it
 * lives here (a second feature needed it).
 */

export type PersonKeys = { readonly [action: string]: { readonly [stored: string]: string } };

type EventLike = { id: string; action: string; data: unknown };

/** The person IDs an event's `data` holds, read through `keys`; throws when a listed key is missing. */
export function personIdsIn(keys: PersonKeys, row: EventLike): string[] {
  const stored = keys[row.action];
  if (!stored) return [];
  const data = row.data as { [key: string]: unknown };
  return Object.keys(stored).map((key) => {
    const id = data[key];
    if (typeof id !== 'string') throw new Error(`Audit event ${row.id} has no ${key}`);
    return id;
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
  return Object.fromEntries(
    Object.entries(row.data as { [key: string]: unknown }).map(([key, value]) => {
      const shown = stored[key];
      return shown === undefined ? [key, value] : [shown, personRef(value as string)];
    }),
  );
}
