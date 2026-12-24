/**
 * What a tenant is right now, derived from its stored facts and the time (ADR 0017). Nothing here
 * is stored, so the gate, the sweep, and the views cannot disagree. Pure: the caller passes `now`.
 *
 * The end date `endsOn` is a Riyadh calendar date and is day 1. The tenant is read-only through
 * day 28, deletion is due from 00:00 Riyadh of day 29, and day 30 is kept for a retry.
 */
export type TenantLifecycleState =
  | 'setting_up'
  | 'ready'
  | 'suspended'
  | 'read_only'
  | 'deleting'
  | 'deleted';

export type TenantFacts = {
  /** The tenant has a domain and a live General Counsel. */
  ready: boolean;
  /** A suspension is open. */
  suspended: boolean;
  /** `YYYY-MM-DD` in Riyadh, or null when no end is set. */
  endsOn: string | null;
  deletedAt: Date | null;
};

export type TenantLifecycle = {
  state: TenantLifecycleState;
  /** Day of the end window, 1 on the end date; null before it starts or when no end is set. */
  day: number | null;
  /** The last read-only date (day 28), or null when no end is set. */
  readOnlyUntil: string | null;
  /** The date deletion starts (day 29), or null when no end is set. */
  deletesOn: string | null;
};

export const DAY_MS = 24 * 3_600_000;
const RIYADH_OFFSET_MS = 3 * 3_600_000;
export const READ_ONLY_LAST_DAY = 28;
export const DELETION_DAY = 29;
export const REMINDER_DAY = 22;

/** The Riyadh calendar date of an instant, `YYYY-MM-DD`. Riyadh is UTC+3 all year. */
export function riyadhDate(at: Date): string {
  return new Date(at.getTime() + RIYADH_OFFSET_MS).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The last read-only date (day 28) for an end date, which is day 1. */
export function readOnlyUntilOf(endsOn: string): string {
  return addDays(endsOn, READ_ONLY_LAST_DAY - 1);
}

/** The date deletion starts (day 29) for an end date, which is day 1. */
export function deletesOnOf(endsOn: string): string {
  return addDays(endsOn, DELETION_DAY - 1);
}

/**
 * The instant day 30 is over (00:00 Riyadh of day 31): a deletion that is still not done then is
 * overdue against the 30 days FR-8.12c promises, and Owners are alerted a second time.
 */
export function deletionOverdueFrom(endsOn: string): Date {
  return new Date(Date.parse(addDays(endsOn, 30)) - RIYADH_OFFSET_MS);
}

/**
 * The end dates whose deletion reminder is due on a Riyadh date: day 22 through day 28, so a pass
 * that missed day 22 still sends it before deletion starts. `from` and `to` are inclusive.
 */
export function reminderDueEndDates(today: string): { from: string; to: string } {
  return {
    from: addDays(today, -(READ_ONLY_LAST_DAY - 1)),
    to: addDays(today, -(REMINDER_DAY - 1)),
  };
}

/**
 * The end dates whose read-only window is open on a Riyadh date: today is day 1 through day 28 of
 * them. `from` and `to` are inclusive. The export is built, and its notice queued, for these.
 */
export function readOnlyWindowEndDates(today: string): { from: string; to: string } {
  return { from: addDays(today, -(READ_ONLY_LAST_DAY - 1)), to: today };
}

export function deriveTenantLifecycle(facts: TenantFacts, now: Date): TenantLifecycle {
  const { endsOn } = facts;
  const day =
    endsOn === null ? null : (Date.parse(riyadhDate(now)) - Date.parse(endsOn)) / DAY_MS + 1;
  const readOnlyUntil = endsOn === null ? null : readOnlyUntilOf(endsOn);
  const deletesOn = endsOn === null ? null : deletesOnOf(endsOn);
  const started = day !== null && day >= 1;

  let state: TenantLifecycleState;
  if (facts.deletedAt !== null) state = 'deleted';
  else if (started && day >= DELETION_DAY) state = 'deleting';
  else if (started && day <= READ_ONLY_LAST_DAY) state = 'read_only';
  else if (facts.suspended) state = 'suspended';
  else state = facts.ready ? 'ready' : 'setting_up';

  return { state, day: started ? day : null, readOnlyUntil, deletesOn };
}

/**
 * What a tenant's people may do right now, the one answer the gate, the session, sign-in, and the
 * views share: `open` (everything), `suspended` and `read_only` (reads only, ADR 0017), and
 * `closed` (from day 29: no session and no sign-in).
 */
export type TenantAccess = 'open' | 'suspended' | 'read_only' | 'closed';

/** The facts the access needs; whether the tenant is set up does not change what it may do. */
export type TenantAccessFacts = Omit<TenantFacts, 'ready'>;

export function tenantAccessAt(facts: TenantAccessFacts, now: Date): TenantAccess {
  const { state } = deriveTenantLifecycle({ ...facts, ready: true }, now);
  if (state === 'deleting' || state === 'deleted') return 'closed';
  if (state === 'suspended' || state === 'read_only') return state;
  return 'open';
}
