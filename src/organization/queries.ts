import { type ExpressionBuilder, sql } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import type { BuiltInDay, ChangedYear } from '../core/calendar/calendar-day.ts';
import type { Db } from '../platform/db/db.ts';
import type { DB, Priority, Role, ServiceType } from '../platform/db/schema.ts';
import type { CalendarDayInput } from './core/calendar-rules.ts';
import type { SlaPolicy } from './core/default-sla-policies.ts';
import type { CalendarSettings } from './core/settings-events.ts';

/** The tenant a domain belongs to, if any; domains are unique system-wide. */
export async function findTenantIdByDomain(db: Db, domain: string): Promise<string | null> {
  const row = await db
    .selectFrom('email_domains')
    .select('tenant_id')
    .where('domain', '=', domain)
    .executeTakeFirst();
  return row?.tenant_id ?? null;
}

export async function insertTenant(db: Db, name: string, at: Date): Promise<string> {
  const row = await db
    .insertInto('tenants')
    .values({ name, created_at: at })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

export async function insertEmailDomain(db: Db, tenantId: string, domain: string, at: Date) {
  await db
    .insertInto('email_domains')
    .values({ tenant_id: tenantId, domain, created_at: at })
    .execute();
}

/**
 * Registers a domain unless some tenant already holds it: the unique index on `domain` decides
 * between two tenants adding it at once, and the loser gets `null` (the row's ID otherwise).
 */
export async function insertEmailDomainIfFree(
  db: Db,
  tenantId: string,
  domain: string,
  at: Date,
): Promise<string | null> {
  const row = await db
    .insertInto('email_domains')
    .values({ tenant_id: tenantId, domain, created_at: at })
    .onConflict((conflict) => conflict.column('domain').doNothing())
    .returning('id')
    .executeTakeFirst();
  return row?.id ?? null;
}

/** The tenant's registered domains, oldest first. */
export async function findEmailDomains(db: Db, tenantId: string) {
  return db
    .selectFrom('email_domains')
    .select(['id', 'domain', 'created_at'])
    .where('tenant_id', '=', tenantId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
}

/** One of the tenant's domains, not locked: a caller who may be refused reads it before taking a lock. */
export async function findEmailDomain(db: Db, tenantId: string, id: string) {
  return db
    .selectFrom('email_domains')
    .select(['id', 'domain', 'created_at'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .executeTakeFirst();
}

/** One of the tenant's domains, locked so two removals of it cannot both succeed. */
export async function findEmailDomainForUpdate(db: Db, tenantId: string, id: string) {
  return db
    .selectFrom('email_domains')
    .select(['id', 'domain', 'created_at'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
}

export async function deleteEmailDomain(db: Db, tenantId: string, id: string) {
  await db
    .deleteFrom('email_domains')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .execute();
}

export async function insertCalendar(
  db: Db,
  tenantId: string,
  calendar: CalendarSettings,
  at: Date,
) {
  await db
    .insertInto('working_calendars')
    .values({
      tenant_id: tenantId,
      time_zone: calendar.timeZone,
      work_days: [...calendar.workDays],
      working_start: calendar.workingHours.start,
      working_end: calendar.workingHours.end,
      updated_at: at,
    })
    .execute();
}

export async function insertSlaPolicies(
  db: Db,
  tenantId: string,
  policies: readonly SlaPolicy[],
  at: Date,
) {
  await db
    .insertInto('sla_policies')
    .values(
      policies.map((policy) => ({
        tenant_id: tenantId,
        service_type: policy.serviceType,
        priority: policy.priority,
        sla_working_days: policy.slaWorkingDays,
        notice_working_hours: policy.noticeWorkingHours,
        updated_at: at,
      })),
    )
    .execute();
}

/** An active user whose roles were granted by the operator (`granted_by` null). */
export async function insertActiveUser(
  db: Db,
  tenantId: string,
  user: { email: string; name: string; roles: readonly Role[]; passwordHash: string | null },
  at: Date,
): Promise<string> {
  const row = await db
    .insertInto('users')
    .values({
      tenant_id: tenantId,
      email: user.email,
      password_hash: user.passwordHash,
      name: user.name,
      status: 'active',
      created_at: at,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  if (user.roles.length > 0) {
    await db
      .insertInto('role_grants')
      .values(
        user.roles.map((role) => ({ tenant_id: tenantId, user_id: row.id, role, granted_at: at })),
      )
      .execute();
  }
  return row.id;
}

export async function findNoticeWorkingHours(
  db: Db,
  tenantId: string,
  serviceType: ServiceType,
  priority: Priority,
): Promise<number | null> {
  const row = await db
    .selectFrom('sla_policies')
    .select('notice_working_hours')
    .where('tenant_id', '=', tenantId)
    .where('service_type', '=', serviceType)
    .where('priority', '=', priority)
    .executeTakeFirst();
  return row?.notice_working_hours ?? null;
}

/** The SLA duration of a service type and priority, in working days, or null if no row exists. */
export async function findSlaWorkingDays(
  db: Db,
  tenantId: string,
  serviceType: ServiceType,
  priority: Priority,
): Promise<number | null> {
  const row = await db
    .selectFrom('sla_policies')
    .select('sla_working_days')
    .where('tenant_id', '=', tenantId)
    .where('service_type', '=', serviceType)
    .where('priority', '=', priority)
    .executeTakeFirst();
  return row?.sla_working_days ?? null;
}

/** The tenant's SLA table, in service type then priority order (the enums' declared order). */
export async function findSlaPolicies(db: Db, tenantId: string) {
  return db
    .selectFrom('sla_policies')
    .select(['service_type', 'priority', 'sla_working_days', 'notice_working_hours', 'updated_at'])
    .where('tenant_id', '=', tenantId)
    .orderBy('service_type')
    .orderBy('priority')
    .execute();
}

/**
 * One policy row, locked until the transaction ends: `updateSlaPolicy` reads the "before" values
 * of its event here, so two updates of one row at once cannot both start from the same values.
 */
export async function findSlaPolicyForUpdate(
  db: Db,
  tenantId: string,
  serviceType: ServiceType,
  priority: Priority,
) {
  return db
    .selectFrom('sla_policies')
    .select(['sla_working_days', 'notice_working_hours'])
    .where('tenant_id', '=', tenantId)
    .where('service_type', '=', serviceType)
    .where('priority', '=', priority)
    .forUpdate()
    .executeTakeFirst();
}

export async function updateSlaPolicyRow(
  db: Db,
  tenantId: string,
  serviceType: ServiceType,
  priority: Priority,
  values: { slaWorkingDays: number; noticeWorkingHours: number },
  at: Date,
) {
  await db
    .updateTable('sla_policies')
    .set({
      sla_working_days: values.slaWorkingDays,
      notice_working_hours: values.noticeWorkingHours,
      updated_at: at,
    })
    .where('tenant_id', '=', tenantId)
    .where('service_type', '=', serviceType)
    .where('priority', '=', priority)
    .execute();
}

/** The tenant's week and hours; every tenant is provisioned with one. */
export async function findWorkingCalendar(db: Db, tenantId: string) {
  return db
    .selectFrom('working_calendars')
    .select(['time_zone', 'work_days', 'working_start', 'working_end'])
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
}

/**
 * The tenant's week and hours, locked until the transaction ends: `updateCalendar` reads the
 * "before" values of its event here, so two updates at once cannot both start from the same row.
 */
export async function findWorkingCalendarForUpdate(db: Db, tenantId: string) {
  return db
    .selectFrom('working_calendars')
    .select(['time_zone', 'work_days', 'working_start', 'working_end'])
    .where('tenant_id', '=', tenantId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

export async function updateWorkingCalendar(
  db: Db,
  tenantId: string,
  calendar: CalendarSettings,
  at: Date,
) {
  await db
    .updateTable('working_calendars')
    .set({
      time_zone: calendar.timeZone,
      work_days: [...calendar.workDays],
      working_start: calendar.workingHours.start,
      working_end: calendar.workingHours.end,
      updated_at: at,
    })
    .where('tenant_id', '=', tenantId)
    .execute();
}

const CALENDAR_DAY_COLUMNS = [
  'id',
  'kind',
  'built_in',
  'name_ar',
  'name_en',
  'start_date',
  'length_days',
  'repeats',
  'hours_start',
  'hours_end',
] as const;

/** The entry's changed years, in year order, read with the entry so both come from one moment. */
function changedYearsOf(eb: ExpressionBuilder<DB, 'calendar_days'>) {
  return jsonArrayFrom(
    eb
      .selectFrom('calendar_day_changes as c')
      .select([
        'c.repeat_year as repeatYear',
        'c.start_date as startDate',
        'c.length_days as lengthDays',
      ])
      .whereRef('c.tenant_id', '=', 'calendar_days.tenant_id')
      .whereRef('c.calendar_day_id', '=', 'calendar_days.id')
      .orderBy('c.repeat_year'),
  ).as('changed_years');
}

/** Every column an entry's writer sets; the built-in mark is set only when the row is made. */
function calendarDayValues(day: CalendarDayInput) {
  return {
    kind: day.kind,
    name_ar: day.nameAr,
    name_en: day.nameEn,
    start_date: day.startDate,
    length_days: day.lengthDays,
    repeats: day.repeats,
    hours_start: day.hours?.start ?? null,
    hours_end: day.hours?.end ?? null,
  };
}

/** All of the tenant's entries, by first date. */
export async function findCalendarDays(db: Db, tenantId: string) {
  return db
    .selectFrom('calendar_days')
    .select(CALENDAR_DAY_COLUMNS)
    .select(changedYearsOf)
    .where('tenant_id', '=', tenantId)
    .orderBy('start_date')
    .orderBy('id')
    .execute();
}

/** One of the tenant's days; a caller that goes on to write holds the calendar row lock and reads it again. */
export async function findCalendarDay(db: Db, tenantId: string, id: string) {
  return db
    .selectFrom('calendar_days')
    .select(CALENDAR_DAY_COLUMNS)
    .select(changedYearsOf)
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .executeTakeFirst();
}

export type CalendarDayRow = Awaited<ReturnType<typeof findCalendarDays>>[number];

/** Inserts an entry; `builtIn` is null for one of the company's own. */
export async function insertCalendarDay(
  db: Db,
  tenantId: string,
  day: CalendarDayInput,
  builtIn: BuiltInDay | null,
): Promise<string> {
  const row = await db
    .insertInto('calendar_days')
    .values({ tenant_id: tenantId, built_in: builtIn, ...calendarDayValues(day) })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

export async function updateCalendarDayRow(
  db: Db,
  tenantId: string,
  id: string,
  day: CalendarDayInput,
) {
  await db
    .updateTable('calendar_days')
    .set(calendarDayValues(day))
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .execute();
}

/** Stores one changed year of an entry, replacing the one the year had. */
export async function upsertChangedYear(
  db: Db,
  tenantId: string,
  dayId: string,
  change: ChangedYear,
) {
  const values = { start_date: change.startDate, length_days: change.lengthDays };
  await db
    .insertInto('calendar_day_changes')
    .values({
      tenant_id: tenantId,
      calendar_day_id: dayId,
      repeat_year: change.repeatYear,
      ...values,
    })
    .onConflict((conflict) =>
      conflict.columns(['tenant_id', 'calendar_day_id', 'repeat_year']).doUpdateSet(values),
    )
    .execute();
}

/** Removes these changed years of one entry, or all of them when no years are given. */
export async function deleteChangedYears(
  db: Db,
  tenantId: string,
  dayId: string,
  repeatYears?: readonly number[],
) {
  await db
    .deleteFrom('calendar_day_changes')
    .where('tenant_id', '=', tenantId)
    .where('calendar_day_id', '=', dayId)
    .$if(repeatYears !== undefined, (query) => query.where('repeat_year', 'in', repeatYears ?? []))
    .execute();
}

/** Removes the entry and its changed years. */
export async function deleteCalendarDay(db: Db, tenantId: string, id: string) {
  await deleteChangedYears(db, tenantId, id);
  await db
    .deleteFrom('calendar_days')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .execute();
}

const TENANT_VIEW_COLUMNS = [
  'id',
  'name',
  'created_at',
  'ends_on',
  'deleted_at',
  'backups_expire_on',
  'deletion_attempts',
  'deletion_failed_at',
  'deletion_next_at',
  'deletion_stopped_at',
] as const;

/** A tenant's own row, with the lifecycle facts the view derives from, or null. */
export async function findTenantRow(db: Db, tenantId: string) {
  return (
    (await db
      .selectFrom('tenants')
      .select(TENANT_VIEW_COLUMNS)
      .where('id', '=', tenantId)
      .executeTakeFirst()) ?? null
  );
}

/**
 * The tenant's own row, locked `FOR NO KEY UPDATE` so two renames of it queue; the locks that
 * only reference the tenant (`FOR KEY SHARE` through a foreign key) do not wait for it.
 */
export async function findTenantRowForUpdate(db: Db, tenantId: string) {
  return (
    (await db
      .selectFrom('tenants')
      .select(['id', 'name', 'created_at'])
      .where('id', '=', tenantId)
      .forNoKeyUpdate()
      .executeTakeFirst()) ?? null
  );
}

/**
 * The tenant's row locked `FOR SHARE`: it waits for a suspension or an end in flight (they hold
 * `FOR NO KEY UPDATE`) and holds one back until the caller commits, and two such callers do not
 * wait for each other. True when the tenant exists.
 */
export async function lockTenantRowShared(db: Db, tenantId: string): Promise<boolean> {
  const row = await db
    .selectFrom('tenants')
    .select('id')
    .where('id', '=', tenantId)
    .forShare()
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Sets or clears the end date (day 1 of the end window); call it with the tenant row locked.
 * The database refuses a date before its own today and any change once the deletion day
 * (`tenant-lifecycle.ts`) has come (trigger `tenants_ends_on_guard`, migration 0041): the answer
 * says which. The commands check first on the app clock, so a refusal here means the two clocks
 * disagree around Riyadh midnight.
 */
export async function setTenantEndsOn(
  db: Db,
  tenantId: string,
  endsOn: string | null,
): Promise<'set' | 'in_past' | 'due'> {
  try {
    await db.updateTable('tenants').set({ ends_on: endsOn }).where('id', '=', tenantId).execute();
    return 'set';
  } catch (error) {
    const { code, constraint } = error as { code?: string; constraint?: string };
    if (code === '23514' && constraint === 'tenants_ends_on_not_past') return 'in_past';
    if (code === '23514' && constraint === 'tenants_ends_on_due') return 'due';
    throw error;
  }
}

/** Opens a suspension; the partial unique index allows one open per tenant. */
export async function openSuspension(db: Db, tenantId: string, at: Date) {
  await db
    .insertInto('tenant_suspensions')
    .values({ tenant_id: tenantId, started_at: at })
    .execute();
}

export async function closeSuspension(db: Db, tenantId: string, at: Date) {
  await db
    .updateTable('tenant_suspensions')
    .set({ ended_at: at })
    .where('tenant_id', '=', tenantId)
    .where('ended_at', 'is', null)
    .execute();
}

/** Records the account an operator invited as the tenant's Tenant-Admin (see `createTenant`). */
export async function setTenantWatheeqAdmin(db: Db, tenantId: string, userId: string) {
  await db
    .updateTable('tenants')
    .set({ watheeq_admin_id: userId })
    .where('id', '=', tenantId)
    .execute();
}
export async function updateTenantName(db: Db, tenantId: string, name: string) {
  await db.updateTable('tenants').set({ name }).where('id', '=', tenantId).execute();
}

/**
 * One page of tenants, newest first; the ID breaks a tie between tenants created at the same
 * instant, so the `(created_at, id)` keyset neither drops nor repeats one at a page boundary.
 */
export async function findTenantRowsPage(
  db: Db,
  query: { after: { at: Date; id: string } | null; limit: number },
) {
  let rows = db.selectFrom('tenants').select(TENANT_VIEW_COLUMNS);
  const { after } = query;
  if (after) {
    rows = rows.where((eb) =>
      eb(eb.refTuple('created_at', 'id'), '<', eb.tuple(after.at, after.id)),
    );
  }
  return rows.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(query.limit).execute();
}

/** The open suspension of each of the given tenants that has one: when it began. */
export async function findOpenSuspensionsOf(db: Db, tenantIds: readonly string[]) {
  if (tenantIds.length === 0) return [];
  return db
    .selectFrom('tenant_suspensions')
    .select(['tenant_id', 'started_at'])
    .where('tenant_id', 'in', tenantIds)
    .where('ended_at', 'is', null)
    .execute();
}

/** The registered domains of the given tenants, oldest first within a tenant. */
export async function findEmailDomainsOf(db: Db, tenantIds: readonly string[]) {
  if (tenantIds.length === 0) return [];
  return db
    .selectFrom('email_domains')
    .select(['tenant_id', 'domain'])
    .where('tenant_id', 'in', tenantIds)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
}

/** How many users each of the given tenants holds in each status; a status with none is absent. */
export async function countUsersByStatusOf(db: Db, tenantIds: readonly string[]) {
  if (tenantIds.length === 0) return [];
  return db
    .selectFrom('users')
    .select(['tenant_id', 'status', (eb) => eb.fn.countAll<string>().as('n')])
    .where('tenant_id', 'in', tenantIds)
    .groupBy(['tenant_id', 'status'])
    .execute();
}

/** The IDs among `tenantIds` that hold a live `gc` grant at `now` (see `findTenantGcId`). */
export async function findTenantIdsWithGc(db: Db, tenantIds: readonly string[], now: Date) {
  if (tenantIds.length === 0) return [];
  const rows = await db
    .selectFrom('role_grants')
    .select('tenant_id')
    .where('tenant_id', 'in', tenantIds)
    .where('role', '=', 'gc')
    .where((eb) => eb.or([eb('ends_at', 'is', null), eb('ends_at', '>', now)]))
    .execute();
  return rows.map((row) => row.tenant_id);
}

/**
 * The account each given tenant's operator invited when creating it (`tenants.watheeq_admin_id`);
 * a tenant made without one is absent. An erased account has no address (email null).
 */
export async function findWatheeqAdminsOf(db: Db, tenantIds: readonly string[]) {
  if (tenantIds.length === 0) return [];
  return db
    .selectFrom('tenants as t')
    .innerJoin('users as u', (join) =>
      join.onRef('u.tenant_id', '=', 't.id').onRef('u.id', '=', 't.watheeq_admin_id'),
    )
    .select(['t.id as tenant_id', 'u.id as user_id', 'u.email', 'u.status'])
    .where('t.id', 'in', tenantIds)
    .execute();
}

export type CustomerContactRow = { name: string; email: string; locale: 'ar' | 'en' };

/**
 * The customer contacts of the given tenants (the contract record, FR-O6.6), in the order they
 * were set within a tenant (IDs are time-ordered and `replaceCustomerContacts` inserts in order).
 * Any command that needs "has a contact" or the list reads it here.
 */
export async function findCustomerContactsOf(db: Db, tenantIds: readonly string[]) {
  if (tenantIds.length === 0) return [];
  return db
    .selectFrom('customer_contacts')
    .select(['tenant_id', 'name', 'email', 'locale'])
    .where('tenant_id', 'in', tenantIds)
    .orderBy('id')
    .execute();
}

/** Replaces the tenant's whole contact list; call it with the tenant row locked. */
export async function replaceCustomerContacts(
  db: Db,
  tenantId: string,
  contacts: readonly CustomerContactRow[],
  at: Date,
) {
  await db.deleteFrom('customer_contacts').where('tenant_id', '=', tenantId).execute();
  // One insert each, so the IDs follow the list's order.
  for (const contact of contacts) {
    await db
      .insertInto('customer_contacts')
      .values({ tenant_id: tenantId, ...contact, created_at: at })
      .execute();
  }
}

/**
 * The next tenant whose export is due, or null: a live tenant whose read-only window is open
 * (`ends_on` in `window`) and whose export for that end date is not ready, either never tried or
 * building with its retry time come. One tenant per call; a tenant that keeps failing waits for
 * its own retry time, so it never holds back another.
 */
export async function findNextExportDue(
  db: Db,
  window: { from: string; to: string },
  now: Date,
): Promise<{ tenantId: string; endsOn: string } | null> {
  const row = await db
    .selectFrom('tenants')
    .leftJoin('tenant_exports', (join) =>
      join
        .onRef('tenant_exports.tenant_id', '=', 'tenants.id')
        .onRef('tenant_exports.ends_on', '=', 'tenants.ends_on'),
    )
    .select(['tenants.id as tenantId', 'tenants.ends_on as endsOn'])
    .where('tenants.deleted_at', 'is', null)
    .where('tenants.ends_on', '>=', window.from)
    .where('tenants.ends_on', '<=', window.to)
    .where((eb) =>
      eb.or([
        eb('tenant_exports.tenant_id', 'is', null),
        eb.and([
          eb('tenant_exports.status', '=', 'building'),
          eb('tenant_exports.next_attempt_at', '<=', now),
        ]),
      ]),
    )
    .orderBy('tenants.ends_on')
    .orderBy('tenants.id')
    .limit(1)
    .executeTakeFirst();
  return row && row.endsOn !== null ? { tenantId: row.tenantId, endsOn: row.endsOn } : null;
}

/**
 * Records a stored export file to remove: one that no export row will name any more. Each record is
 * its own row, so removing an earlier record of a key never takes a later one. Returns its id.
 */
export async function insertExportDiscard(db: Db, tenantId: string, storageKey: string, at: Date) {
  const { id } = await db
    .insertInto('tenant_export_discards')
    .values({ tenant_id: tenantId, storage_key: storageKey, created_at: at })
    .returning('id')
    .executeTakeFirstOrThrow();
  return id;
}

/**
 * The discarded export files still to remove, oldest first, at most `limit`. Across every tenant,
 * deleted and quiet ones too: a file to remove is removed whatever its tenant's state.
 */
export async function findOldestExportDiscards(db: Db, limit: number) {
  const rows = await db
    .selectFrom('tenant_export_discards')
    .select(['tenant_id', 'id', 'storage_key'])
    .orderBy('created_at')
    .orderBy('id')
    .limit(limit)
    .execute();
  return rows.map((row) => ({ tenantId: row.tenant_id, id: row.id, storageKey: row.storage_key }));
}

/** Forgets one discard; call it only once its object is gone. */
export async function deleteExportDiscard(db: Db, tenantId: string, id: string) {
  await db
    .deleteFrom('tenant_export_discards')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .execute();
}

/**
 * Claims a build of one export: counts the attempt, writes this build's key on the row before
 * anything is stored, and records when the next try is due, so a crash mid-build is retried like
 * any failure and leaves a key the row still names. The key of an earlier unfinished build is
 * recorded as a discard. Returns false when the export is already ready. Takes a transaction: the
 * earlier key must not leave the row without reaching the discards.
 */
export async function startExportAttempt(
  tx: Db,
  tenantId: string,
  endsOn: string,
  storageKey: string,
  at: Date,
  retryAfter: (attempts: number) => Date,
): Promise<boolean> {
  // Holds the row's lock to the end; `storage_key` comes back as the earlier build left it.
  const row = await tx
    .insertInto('tenant_exports')
    .values({
      tenant_id: tenantId,
      ends_on: endsOn,
      attempts: 1,
      next_attempt_at: at,
      created_at: at,
    })
    .onConflict((oc) =>
      oc
        .columns(['tenant_id', 'ends_on'])
        .doUpdateSet((eb) => ({ attempts: eb('tenant_exports.attempts', '+', 1) }))
        .where('tenant_exports.status', '=', 'building'),
    )
    .returning(['attempts', 'storage_key'])
    .executeTakeFirst();
  if (!row) return false;
  if (row.storage_key !== null) await insertExportDiscard(tx, tenantId, row.storage_key, at);
  await tx
    .updateTable('tenant_exports')
    .set({ storage_key: storageKey, next_attempt_at: retryAfter(row.attempts) })
    .where('tenant_id', '=', tenantId)
    .where('ends_on', '=', endsOn)
    .execute();
  return true;
}

/**
 * Marks the export ready once its object is completely stored, but only the row that still holds
 * this build's key: a row deleted by a cancel, claimed by a later build, or made anew for the same
 * date is left alone. Returns whether it marked the row.
 */
export async function markExportReady(
  db: Db,
  tenantId: string,
  endsOn: string,
  stored: { storageKey: string; sizeBytes: number; at: Date },
): Promise<boolean> {
  const row = await db
    .updateTable('tenant_exports')
    .set({ status: 'ready', size_bytes: stored.sizeBytes, built_at: stored.at })
    .where('tenant_id', '=', tenantId)
    .where('ends_on', '=', endsOn)
    .where('storage_key', '=', stored.storageKey)
    .returning('tenant_id')
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Deletes the export row of one end date, so a new end date of the same value builds afresh.
 * Returns the key the row held, in any state, or null when there was none: a building row names
 * the file of its build, stored or not.
 */
export async function deleteTenantExport(db: Db, tenantId: string, endsOn: string) {
  const row = await db
    .deleteFrom('tenant_exports')
    .where('tenant_id', '=', tenantId)
    .where('ends_on', '=', endsOn)
    .returning('storage_key')
    .executeTakeFirst();
  return row?.storage_key ?? null;
}

/**
 * The tenant's export for one end date, or null when none was started. The caller names the
 * tenant's current `ends_on`. A building row holds a key too, so only `ready` says there is a
 * file to hand out.
 */
export async function findTenantExport(db: Db, tenantId: string, endsOn: string) {
  return (
    (await db
      .selectFrom('tenant_exports')
      .select(['status', 'storage_key', 'size_bytes'])
      .where('tenant_id', '=', tenantId)
      .where('ends_on', '=', endsOn)
      .executeTakeFirst()) ?? null
  );
}

/**
 * What the deletion run judges on: the end date, the deletion, and whether the deletion day has
 * come on the database's own Riyadh date (`tenant_deletion_due`), the clock the
 * audit function checks, so the two never disagree. Null for no such tenant.
 */
export async function findTenantDeletionFacts(db: Db, tenantId: string) {
  return (
    (await db
      .selectFrom('tenants')
      .select([
        'deleted_at',
        'backups_expire_on',
        'deletion_attempts',
        'ends_on',
        sql<boolean>`coalesce(tenant_deletion_due(ends_on, now()), false)`.as('due'),
      ])
      .where('id', '=', tenantId)
      .executeTakeFirst()) ?? null
  );
}

/**
 * The tenant whose deletion run is due now, if any: one per call. Due is the database's own rule
 * and clock (`tenant_deletion_due(ends_on, now())`, ADR 0016), never the app's; only the retry
 * time, which the app wrote itself, is compared with the app's `now`. A tenant whose deletion
 * stopped is never listed. Oldest end date first.
 */
export async function findNextTenantDeletionDue(db: Db, now: Date) {
  return (
    (await db
      .selectFrom('tenants')
      .select('id')
      .where('deleted_at', 'is', null)
      .where('deletion_stopped_at', 'is', null)
      .where(sql<boolean>`coalesce(tenant_deletion_due(ends_on, now()), false)`)
      .where((eb) => eb.or([eb('deletion_next_at', 'is', null), eb('deletion_next_at', '<=', now)]))
      .orderBy('ends_on')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst()) ?? null
  );
}

/** What the failure record judges on, read under the tenant row lock. */
export async function findTenantDeletionFailureFacts(db: Db, tenantId: string) {
  return (
    (await db
      .selectFrom('tenants')
      .select([
        'deleted_at',
        'deletion_attempts',
        'deletion_failed_at',
        'deletion_next_at',
        'deletion_stopped_at',
        sql<boolean>`coalesce(tenant_deletion_due(ends_on, now()), false)`.as('due'),
      ])
      .where('id', '=', tenantId)
      .executeTakeFirst()) ?? null
  );
}

/** Records a failed run: when it failed and the earliest time the sweep may try again. */
export async function markTenantDeletionFailed(db: Db, tenantId: string, at: Date, nextAt: Date) {
  await db
    .updateTable('tenants')
    .set({ deletion_failed_at: at, deletion_next_at: nextAt })
    .where('id', '=', tenantId)
    .execute();
}

/** Stops the retries: the sweep skips the tenant until `deletion_stopped_at` is cleared. */
export async function markTenantDeletionStopped(db: Db, tenantId: string, at: Date) {
  await db
    .updateTable('tenants')
    .set({ deletion_stopped_at: at })
    .where('id', '=', tenantId)
    .execute();
}

/**
 * The fallback when a failure could not be recorded: waits until the next 00:00 Riyadh on the
 * database's own clock and touches nothing else, so one tenant whose record fails cannot hold every other due tenant.
 */
export async function delayTenantDeletionRetry(db: Db, tenantId: string) {
  await db
    .updateTable('tenants')
    .set({
      deletion_next_at: sql<Date>`((now() at time zone 'Asia/Riyadh')::date + 1)::timestamp at time zone 'Asia/Riyadh'`,
    })
    .where('id', '=', tenantId)
    .execute();
}

/**
 * Counts one deletion run on the tenant: one more `deletion_attempts`. A tenant with
 * attempts above 0 is past the point where an operator may cancel or move its end.
 */
export async function markTenantDeletionAttempt(db: Db, tenantId: string) {
  await db
    .updateTable('tenants')
    .set({ deletion_attempts: sql`deletion_attempts + 1` })
    .where('id', '=', tenantId)
    .execute();
}

/** Opens the record of a deletion run that begins; the database refuses a second open one. */
export async function insertTenantDeletionRun(db: Db, tenantId: string, startedAt: Date) {
  await db
    .insertInto('tenant_deletion_runs')
    .values({ tenant_id: tenantId, started_at: startedAt })
    .execute();
}

/** The record of a run that failed before it could open one: closed from the start. */
export async function insertFailedTenantDeletionRun(db: Db, tenantId: string, at: Date) {
  await db
    .insertInto('tenant_deletion_runs')
    .values({ tenant_id: tenantId, started_at: at, finished_at: at, result: 'failed' })
    .execute();
}

/** Closes the tenant's open run record and returns when that run started; null when it has none. */
export async function closeTenantDeletionRun(
  db: Db,
  tenantId: string,
  result: 'succeeded' | 'failed',
  finishedAt: Date,
) {
  const closed = await db
    .updateTable('tenant_deletion_runs')
    .set({ result, finished_at: finishedAt })
    .where('tenant_id', '=', tenantId)
    .where('finished_at', 'is', null)
    .returning('started_at')
    .executeTakeFirst();
  return closed?.started_at ?? null;
}

/**
 * The records of the tenant's deletion runs, newest first; two that started at the same instant
 * are ordered by ID, newest first, so the order is total.
 */
export async function findTenantDeletionRuns(db: Db, tenantId: string) {
  return db
    .selectFrom('tenant_deletion_runs')
    .select(['id', 'started_at', 'finished_at', 'result'])
    .where('tenant_id', '=', tenantId)
    .orderBy('started_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
}

/** The tenants whose run record is still open, oldest run first. */
export async function findTenantsWithOpenDeletionRun(db: Db): Promise<string[]> {
  const rows = await db
    .selectFrom('tenant_deletion_runs')
    .select('tenant_id')
    .where('finished_at', 'is', null)
    .orderBy('started_at')
    .orderBy('tenant_id')
    .execute();
  return rows.map((row) => row.tenant_id);
}

/** The domain names of the tenant (its `email_domains` rows). */
export async function findEmailDomainNamesOf(db: Db, tenantId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('email_domains')
    .select('domain')
    .where('tenant_id', '=', tenantId)
    .execute();
  return rows.map((row) => row.domain);
}

/**
 * Deletes the sign-in and verification rate-limit rows (no `tenant_id`, keyed by the address
 * typed) of the tenant's people and of anyone typing an address on its domains, returns how many.
 * Call it before the users go: it reads their addresses.
 */
export async function deleteRateLimitRowsOf(
  db: Db,
  tenantId: string,
  domains: readonly string[],
): Promise<number> {
  let removed = 0;
  for (const table of ['login_failures', 'verification_resends'] as const) {
    const result = await db
      .deleteFrom(table)
      .where((eb) =>
        eb.or([
          eb(
            eb.fn('lower', ['email']),
            'in',
            eb
              .selectFrom('users')
              .select((u) => u.fn('lower', ['users.email']).as('email'))
              .where('users.tenant_id', '=', tenantId)
              .where('users.email', 'is not', null),
          ),
          ...(domains.length === 0
            ? []
            : [
                eb(
                  sql<string>`split_part(lower(email), '@', 2)`,
                  'in',
                  domains.map((domain) => domain.toLowerCase()),
                ),
              ]),
        ]),
      )
      .executeTakeFirst();
    removed += Number(result.numDeletedRows);
  }
  return removed;
}

/** Clears the pointer from the tombstone to a user, so the users can be deleted. */
export async function clearWatheeqAdmin(db: Db, tenantId: string) {
  await db
    .updateTable('tenants')
    .set({ watheeq_admin_id: null })
    .where('id', '=', tenantId)
    .execute();
}

/** The tables whose rows all carry a `tenant_id` the tenant's deletion can filter by. */
export type TenantRowsTable = {
  [K in keyof DB]: DB[K] extends { tenant_id: string } ? K : never;
}[keyof DB];

/** Deletes every row of one table that carries the tenant's ID. */
export async function deleteTenantRowsOf(db: Db, table: TenantRowsTable, tenantId: string) {
  const result = await db.deleteFrom(table).where('tenant_id', '=', tenantId).executeTakeFirst();
  return Number(result.numDeletedRows);
}

/** `delete_tenant_audit_events` (migration 0041, replaced in 0043): the only path through the append-only rule. */
export async function deleteTenantAuditEvents(db: Db, tenantId: string): Promise<number> {
  const { rows } = await sql<{ removed: string }>`
    SELECT delete_tenant_audit_events(${tenantId}::uuid) AS removed`.execute(db);
  return Number(rows[0]?.removed ?? 0);
}

/**
 * Marks the tombstone as deleted at the database's `now()`, the clock that decided the tenant was
 * due, and returns that instant. A deleted tenant is neither stopped nor waiting for a retry. The
 * date of the backups' expiry follows in `setBackupsExpireOn`, since it is the Riyadh date of this
 * instant plus the retention.
 */
export async function markTenantDeleted(db: Db, tenantId: string): Promise<Date> {
  const row = await db
    .updateTable('tenants')
    .set({ deleted_at: sql<Date>`now()`, deletion_stopped_at: null, deletion_next_at: null })
    .where('id', '=', tenantId)
    .returning('deleted_at')
    .executeTakeFirstOrThrow();
  if (row.deleted_at === null) throw new Error('A tenant just marked deleted has no deleted_at');
  return row.deleted_at;
}

/** The date the last backup holding the tenant expires; the tenant is already marked deleted. */
export async function setBackupsExpireOn(db: Db, tenantId: string, backupsExpireOn: string) {
  await db
    .updateTable('tenants')
    .set({ backups_expire_on: backupsExpireOn })
    .where('id', '=', tenantId)
    .execute();
}
