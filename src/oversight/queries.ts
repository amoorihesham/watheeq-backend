import { type RawBuilder, sql } from 'kysely';
import type { Actor } from '../core/actor.ts';
import type { Db } from '../platform/db/db.ts';
import { scopedRequests } from '../requests/section-set.ts';

export type Bucket = 'week' | 'month';

/**
 * The period of `GET /oversight`: calendar dates (`YYYY-MM-DD`) in the tenant's time zone, both
 * inclusive. A request's instant is turned into the tenant's calendar date with
 * `AT TIME ZONE <the tenant's zone>` before it is compared or bucketed, so 00:01 Riyadh on a
 * Sunday belongs to that Sunday although UTC still says Saturday.
 */
export type PeriodQuery = { tenantId: string; from: string; to: string };

/**
 * The requests the actor may see, with the columns the period figures read, as a subquery named
 * `requests`: every period query starts here (design.md, codebase.md section 4), so a narrower
 * scope such as a section inherits the visibility rules without touching these queries.
 * `inSection` swaps the visibility builder for the section set, the same rows the section queues list.
 */
const visibleSet = (db: Db, actor: Actor, inSection: boolean) =>
  sql`(${scopedRequests(db, actor, inSection).select([
    'requests.state',
    'requests.outcome',
    'requests.logged_by',
    'requests.requester_was_active',
    'requests.submitted_at',
    'requests.accepted_at',
    'requests.closed_at',
  ])}) AS requests`;

const dayIn = (instant: RawBuilder<unknown>) =>
  sql`(${instant} AT TIME ZONE calendar.time_zone)::date`;

/**
 * The first day of the bucket holding `day`. Postgres weeks start on Monday, so a Sunday-first
 * week is the Monday week of the day after, minus one day; both work on `timestamp`, never on
 * `date`, which `date_trunc` would first turn into a `timestamptz` in the session's zone.
 */
const bucketStart = (day: RawBuilder<unknown>, bucket: Bucket) =>
  bucket === 'week'
    ? sql`(date_trunc('week', (${day} + 1)::timestamp) - interval '1 day')::date`
    : sql`date_trunc('month', ${day}::timestamp)::date`;

/**
 * One row per bucket overlapping the period, in order, with the median wall-clock minutes from
 * submission to acceptance of the requests accepted in it (null and 0 when none).
 *
 * Minutes are elapsed time, which equals wall-clock minutes in a zone without daylight saving
 * (Riyadh); a zone that shifted its clock would need the difference taken in local time.
 *
 * Left out, by what the row says: a request never accepted (`accepted_at` is null: a withdrawal in
 * triage, a rejection), and one logged and accepted at the same instant (`acceptNow`, which waited
 * in no triage; only a logged request can be one). `logged_by IS NOT NULL AND accepted_at =
 * submitted_at` detects it because createRequest writes one `at` for both; a test that logs, then
 * accepts without moving the pinned clock, is therefore excluded from the median too. `percentile_cont(0.5)` is the median, the mean
 * of the two middle values when the count is even; `round` on numeric rounds a half up.
 */
export async function findTimeToAcceptBuckets(
  db: Db,
  actor: Actor,
  { tenantId, from, to }: PeriodQuery,
  bucket: Bucket,
  inSection: boolean,
): Promise<{ period_start: string; median_minutes: number | null; count: number }[]> {
  const step = sql.raw(bucket === 'week' ? `interval '1 week'` : `interval '1 month'`);
  const result = await sql<{
    period_start: string;
    median_minutes: number | null;
    count: number;
  }>`
    WITH calendar AS (
      SELECT time_zone FROM working_calendars WHERE tenant_id = ${tenantId}
    ),
    accepted AS (
      SELECT ${bucketStart(dayIn(sql`requests.accepted_at`), bucket)} AS bucket_start,
             EXTRACT(EPOCH FROM requests.accepted_at - requests.submitted_at) / 60 AS minutes
      FROM ${visibleSet(db, actor, inSection)} CROSS JOIN calendar
      WHERE requests.accepted_at IS NOT NULL
        AND NOT (requests.logged_by IS NOT NULL AND requests.accepted_at = requests.submitted_at)
        AND ${dayIn(sql`requests.accepted_at`)} BETWEEN ${from}::date AND ${to}::date
    )
    SELECT to_char(buckets.bucket_start, 'YYYY-MM-DD') AS period_start,
           round(percentile_cont(0.5) WITHIN GROUP (ORDER BY accepted.minutes)::numeric)::int
             AS median_minutes,
           count(accepted.minutes)::int AS count
    FROM generate_series(
           ${bucketStart(sql`${from}::date`, bucket)}::timestamp,
           ${bucketStart(sql`${to}::date`, bucket)}::timestamp,
           ${step}
         ) AS buckets(bucket_start)
    LEFT JOIN accepted ON accepted.bucket_start = buckets.bucket_start::date
    GROUP BY buckets.bucket_start
    ORDER BY buckets.bucket_start
  `.execute(db);
  return result.rows;
}

/** Requests closed in the period, by the date they closed, split by outcome. */
export async function countClosedInPeriod(
  db: Db,
  actor: Actor,
  { tenantId, from, to }: PeriodQuery,
  inSection: boolean,
): Promise<{ completed: number; withdrawn: number }> {
  const result = await sql<{ completed: number; withdrawn: number }>`
    SELECT count(*) FILTER (WHERE requests.outcome = 'completed')::int AS completed,
           count(*) FILTER (WHERE requests.outcome = 'withdrawn')::int AS withdrawn
    FROM ${visibleSet(db, actor, inSection)}
    CROSS JOIN working_calendars AS calendar
    WHERE calendar.tenant_id = ${tenantId}
      AND requests.state = 'closed'
      AND ${dayIn(sql`requests.closed_at`)} BETWEEN ${from}::date AND ${to}::date
  `.execute(db);
  return result.rows[0] ?? { completed: 0, withdrawn: 0 };
}

/**
 * Requests logged on behalf, by the date they were submitted, and how many of them were for a
 * requester who already had an active account (`requester_was_active`, FR-7.3).
 */
export async function countLoggedOnBehalfInPeriod(
  db: Db,
  actor: Actor,
  { tenantId, from, to }: PeriodQuery,
  inSection: boolean,
): Promise<{ total: number; from_active_accounts: number }> {
  const result = await sql<{ total: number; from_active_accounts: number }>`
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE requests.requester_was_active)::int AS from_active_accounts
    FROM ${visibleSet(db, actor, inSection)}
    CROSS JOIN working_calendars AS calendar
    WHERE calendar.tenant_id = ${tenantId}
      AND requests.logged_by IS NOT NULL
      AND ${dayIn(sql`requests.submitted_at`)} BETWEEN ${from}::date AND ${to}::date
  `.execute(db);
  return result.rows[0] ?? { total: 0, from_active_accounts: 0 };
}

/**
 * The default period's dates: `to` is today in the tenant's zone, `from` is `to` minus 89 days, so the
 * period is the 90 days ending on and including `to` (`to` being the given one when there is one).
 */
export async function findDefaultPeriod(
  db: Db,
  { tenantId, at, to }: { tenantId: string; at: Date; to: string | null },
): Promise<{ from: string; to: string }> {
  const result = await sql<{ from: string; to: string }>`
    SELECT to_char(day - 89, 'YYYY-MM-DD') AS "from", to_char(day, 'YYYY-MM-DD') AS "to"
    FROM (
      SELECT coalesce(${to}::date, (${at}::timestamptz AT TIME ZONE calendar.time_zone)::date) AS day
      FROM working_calendars AS calendar
      WHERE calendar.tenant_id = ${tenantId}
    ) AS today
  `.execute(db);
  const row = result.rows[0];
  if (!row) throw new Error(`Tenant ${tenantId} has no working calendar`);
  return row;
}
