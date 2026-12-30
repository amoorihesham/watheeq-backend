import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, migrate } from '../src/platform/db/migrate.ts';
import { createTestDatabase } from './support/database.ts';
import { DEMO_INSTANT, useTestDeps } from './support/deps.ts';

/**
 * Migration 0049 (tenant calendar, T3): an entry is two names, a first date, a length, and once or
 * yearly. The built-in rows are replaced by five yearly entries and a tenant's own days stay.
 */

const at = DEMO_INSTANT;
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';

/**
 * A database migrated up to the file before `first` (0048 by default), with the directory the later
 * files are copied into.
 */
function oldDatabase(first = '0049') {
  const old = {} as {
    database: Awaited<ReturnType<typeof createTestDatabase>>;
    dir: string;
    client: pg.Client;
  };
  beforeAll(async () => {
    old.database = await createTestDatabase('template0');
    old.dir = await mkdtemp(join(tmpdir(), 'watheeq-migrations-'));
    await copyMigrations(old.dir, (name) => name < first);
    await migrate(old.database.ownerUrl, old.dir);
    old.client = new pg.Client({ connectionString: old.database.ownerUrl });
    await old.client.connect();
  });
  afterAll(async () => {
    await old.client?.end();
    await old.database?.drop();
    await rm(old.dir, { recursive: true, force: true });
  });
  return old;
}

async function copyMigrations(dir: string, wanted: (name: string) => boolean) {
  for (const name of (await readdir(MIGRATIONS_DIR)).filter(wanted)) {
    await copyFile(join(MIGRATIONS_DIR, name), join(dir, name));
  }
}

/** Runs 0049 alone, so that a later migration cannot change what this file proves. */
async function upgrade(old: ReturnType<typeof oldDatabase>) {
  await copyMigrations(old.dir, (name) => name.startsWith('0049'));
  return migrate(old.database.ownerUrl, old.dir);
}

/** Runs 0052 alone on a database that stops at 0051. */
async function shortestDayUpgrade(old: ReturnType<typeof oldDatabase>) {
  await copyMigrations(old.dir, (name) => name.startsWith('0052'));
  return migrate(old.database.ownerUrl, old.dir);
}

async function insertTenantRow(client: pg.Client, name: string): Promise<string> {
  const row = await client.query(
    'INSERT INTO tenants (name, created_at) VALUES ($1, $2) RETURNING id',
    [name, at],
  );
  return row.rows[0].id;
}

async function insertWeek(client: pg.Client, tenantId: string) {
  await client.query(
    `INSERT INTO working_calendars
       (tenant_id, time_zone, work_days, working_start, working_end, updated_at)
     VALUES ($1, 'Asia/Riyadh', '{sunday,monday}', '08:00', '17:00', $2)`,
    [tenantId, at],
  );
}

type OldDay = [kind: string, label: string, start: string, end: string, hours?: [string, string]];

async function insertOldDay(client: pg.Client, tenantId: string, day: OldDay) {
  const [kind, label, start, end, hours] = day;
  await client.query(
    `INSERT INTO calendar_days
       (tenant_id, kind, label, start_date, end_date, hours_start, hours_end)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [tenantId, kind, label, start, end, hours?.[0] ?? null, hours?.[1] ?? null],
  );
}

/** Every entry of a tenant without its ID, the dates as text. */
async function entriesOf(client: pg.Client, tenantId: string) {
  const rows = await client.query(
    `SELECT kind, built_in, name_ar, name_en, start_date::text, length_days, repeats,
            hours_start, hours_end
       FROM calendar_days WHERE tenant_id = $1
      ORDER BY start_date, built_in NULLS LAST, name_en`,
    [tenantId],
  );
  return rows.rows;
}

function entry(
  kind: 'holiday' | 'seasonal_hours',
  builtIn: string | null,
  names: [string, string],
  start: string,
  days: number,
  repeats: 'once' | 'yearly',
  hours?: [string, string],
) {
  return {
    kind,
    built_in: builtIn,
    name_ar: names[0],
    name_en: names[1],
    start_date: start,
    length_days: days,
    repeats,
    hours_start: hours?.[0] ?? null,
    hours_end: hours?.[1] ?? null,
  };
}

const NATIONAL = entry(
  'holiday',
  'national_day',
  ['اليوم الوطني', 'National Day'],
  '2026-09-23',
  1,
  'yearly',
);
const RAMADAN = entry(
  'seasonal_hours',
  'ramadan',
  ['رمضان', 'Ramadan'],
  '2027-02-08',
  30,
  'yearly',
  ['10:00', '16:00'],
);
const FOUNDING = entry(
  'holiday',
  'founding_day',
  ['يوم التأسيس', 'Founding Day'],
  '2027-02-22',
  1,
  'yearly',
);
const FITR = entry(
  'holiday',
  'eid_al_fitr',
  ['عيد الفطر', 'Eid al-Fitr'],
  '2027-03-09',
  4,
  'yearly',
);
const ADHA = entry(
  'holiday',
  'eid_al_adha',
  ['عيد الأضحى', 'Eid al-Adha'],
  '2027-05-16',
  4,
  'yearly',
);

describe('0049 on a tenant that has days', () => {
  const old = oldDatabase();
  let oldTenant: string;
  let emptyTenant: string;
  let deletedTenant: string;
  let eventsBefore: number;

  const eventCount = async () =>
    Number((await old.client.query('SELECT count(*) FROM audit_events')).rows[0].count);

  beforeAll(async () => {
    const { client } = old;
    oldTenant = await insertTenantRow(client, 'Old');
    emptyTenant = await insertTenantRow(client, 'Empty');
    deletedTenant = await insertTenantRow(client, 'Deleted');
    await insertWeek(client, oldTenant);
    await insertWeek(client, emptyTenant);
    const days: OldDay[] = [
      ['holiday', 'eid_al_fitr', '2027-03-10', '2027-03-14'],
      ['ramadan', 'ramadan', '2027-02-08', '2027-03-08', ['09:00', '14:00']],
      ['holiday', 'company_day', '2026-11-19', '2026-11-19'],
      ['holiday', 'year_end', '2026-12-30', '2027-01-02'],
      ['ramadan', 'summer_hours', '2027-07-01', '2027-08-31', ['07:00', '14:00']],
      ['holiday', 'ramadan', '2027-02-07', '2027-02-07'],
    ];
    for (const day of days) await insertOldDay(client, oldTenant, day);
    await client.query(
      `INSERT INTO audit_events
         (tenant_id, actor_id, actor_kind, action, target_type, target_id, at)
       VALUES ($1, NULL, 'system', 'calendar_day.added', 'calendar_day', $1, $2)`,
      [oldTenant, at],
    );
    eventsBefore = await eventCount();

    expect((await upgrade(old)).applied).toEqual(['0049_calendar_entries.sql']);
  });

  it('puts the five yearly entries in place of the built-in rows and keeps its own days once', async () => {
    const company = 'إجازة الشركة';
    expect(await entriesOf(old.client, oldTenant)).toEqual([
      NATIONAL,
      entry('holiday', null, [company, 'Company holiday'], '2026-11-19', 1, 'once'),
      entry('holiday', null, [company, 'Year end'], '2026-12-30', 4, 'once'),
      entry('holiday', null, [company, 'Ramadan'], '2027-02-07', 1, 'once'),
      RAMADAN,
      FOUNDING,
      FITR,
      ADHA,
      entry(
        'seasonal_hours',
        null,
        ['ساعات عمل موسمية', 'Summer hours'],
        '2027-07-01',
        62,
        'once',
        ['07:00', '14:00'],
      ),
    ]);
  });

  it('gives a tenant that had removed every built-in day exactly the five', async () => {
    expect(await entriesOf(old.client, emptyTenant)).toEqual([
      NATIONAL,
      RAMADAN,
      FOUNDING,
      FITR,
      ADHA,
    ]);
  });

  it('gives a deleted tenant, which has no working calendar, nothing', async () => {
    expect(await entriesOf(old.client, deletedTenant)).toEqual([]);
  });

  it('writes no event', async () => {
    expect(eventsBefore).toBe(1);
    expect(await eventCount()).toBe(1);
  });
});

describe('0049 on a day longer than 366 days', () => {
  const old = oldDatabase();

  it('stops on calendar_days_length and changes nothing', async () => {
    const tenantId = await insertTenantRow(old.client, 'Long');
    await insertWeek(old.client, tenantId);
    // 2026-01-01 to 2027-01-02 is 367 days.
    await insertOldDay(old.client, tenantId, ['holiday', 'typo', '2026-01-01', '2027-01-02']);

    await expect(upgrade(old)).rejects.toMatchObject({
      cause: { code: CHECK_VIOLATION, constraint: 'calendar_days_length' },
    });

    const rows = await old.client.query('SELECT label FROM calendar_days');
    expect(rows.rows).toEqual([{ label: 'typo' }]);
  });
});

describe.each([
  ['before 1970', '1969-12-31'],
  ['after 2200', '2201-01-01'],
])('0049 on a day %s', (_name, date) => {
  const old = oldDatabase();

  it('stops on calendar_days_start_date and changes nothing', async () => {
    const tenantId = await insertTenantRow(old.client, 'Far');
    await insertWeek(old.client, tenantId);
    await insertOldDay(old.client, tenantId, ['holiday', 'typo', date, date]);

    await expect(upgrade(old)).rejects.toMatchObject({
      cause: { code: CHECK_VIOLATION, constraint: 'calendar_days_start_date' },
    });

    const rows = await old.client.query('SELECT label FROM calendar_days');
    expect(rows.rows).toEqual([{ label: 'typo' }]);
  });
});

describe('the constraints of calendar_days', () => {
  const t = useTestDeps();

  /** A tenant with a week and no entry, so no default entry decides a case. */
  async function emptyTenant(): Promise<string> {
    const { id } = await t.deps.db
      .insertInto('tenants')
      .values({ name: 'Rows', created_at: at })
      .returning('id')
      .executeTakeFirstOrThrow();
    await t.deps.db
      .insertInto('working_calendars')
      .values({
        tenant_id: id,
        time_zone: 'Asia/Riyadh',
        work_days: ['sunday'],
        working_start: '08:00',
        working_end: '17:00',
        updated_at: at,
      })
      .execute();
    return id;
  }

  type Row = {
    kind?: 'holiday' | 'seasonal_hours';
    built_in?: 'ramadan' | 'eid_al_fitr' | 'eid_al_adha' | null;
    name_ar?: string;
    name_en?: string;
    start_date?: string;
    length_days?: number;
    repeats?: 'once' | 'yearly';
  };

  function insertRow(tenantId: string, row: Row = {}) {
    const seasonal = row.kind === 'seasonal_hours';
    return t.deps.db
      .insertInto('calendar_days')
      .values({
        tenant_id: tenantId,
        kind: 'holiday',
        name_ar: 'إجازة',
        name_en: 'Day off',
        start_date: '2027-05-04',
        length_days: 1,
        repeats: 'once',
        hours_start: seasonal ? '10:00' : null,
        hours_end: seasonal ? '16:00' : null,
        ...row,
      })
      .execute();
  }

  it('lets a tenant have a built-in entry once, and another tenant too', async () => {
    const one = await emptyTenant();
    const other = await emptyTenant();
    const ramadan = { kind: 'seasonal_hours', built_in: 'ramadan' } as const;
    await insertRow(one, ramadan);

    await expect(insertRow(one, ramadan)).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: 'calendar_days_built_in_key',
    });
    await insertRow(other, ramadan);
  });

  it.each([
    ['a start on 1969-12-31', { start_date: '1969-12-31' }, 'calendar_days_start_date'],
    ['a start on 2201-01-01', { start_date: '2201-01-01' }, 'calendar_days_start_date'],
    ['a length of 0', { length_days: 0 }, 'calendar_days_length'],
    [
      'a once entry of 2 days from 2200-12-31',
      { start_date: '2200-12-31', length_days: 2 },
      'calendar_days_last_day',
    ],
    [
      'a once entry of 84,371 days from 1970-01-02',
      { start_date: '1970-01-02', length_days: 84_371 },
      'calendar_days_last_day',
    ],
    [
      'a yearly entry of 366 days',
      { repeats: 'yearly', length_days: 366 },
      'calendar_days_yearly_length',
    ],
    [
      'a yearly Eid al-Fitr of 354 days',
      { built_in: 'eid_al_fitr', repeats: 'yearly', length_days: 354 },
      'calendar_days_yearly_length',
    ],
    [
      'a yearly Eid al-Adha of 354 days',
      { built_in: 'eid_al_adha', repeats: 'yearly', length_days: 354 },
      'calendar_days_yearly_length',
    ],
    [
      'a yearly Ramadan of 354 days',
      { kind: 'seasonal_hours', built_in: 'ramadan', repeats: 'yearly', length_days: 354 },
      'calendar_days_yearly_length',
    ],
    ['a Ramadan as a holiday', { built_in: 'ramadan' }, 'calendar_days_built_in_kind'],
    [
      'an Eid al-Fitr as seasonal hours',
      { kind: 'seasonal_hours', built_in: 'eid_al_fitr' },
      'calendar_days_built_in_kind',
    ],
    ['a name with a space in front', { name_en: ' Day off' }, 'calendar_days_names_trimmed'],
    ['an empty Arabic name', { name_ar: '' }, 'calendar_days_names_trimmed'],
    ['a name of 101 characters', { name_en: 'a'.repeat(101) }, 'calendar_days_names_length'],
    [
      'a name holding U+202E',
      { name_ar: 'إجازة\u202eالشركة' },
      'calendar_days_names_no_control_characters',
    ],
  ] as const)('refuses %s', async (_name, row, constraint) => {
    const tenantId = await emptyTenant();

    await expect(insertRow(tenantId, row)).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint,
    });
  });

  it.each([
    ['a start on 1970-01-01', { start_date: '1970-01-01' }],
    ['a start on 2200-12-31', { start_date: '2200-12-31' }],
    ['a yearly entry of 365 days', { repeats: 'yearly', length_days: 365 }],
    [
      'a yearly Eid al-Fitr of 353 days',
      { built_in: 'eid_al_fitr', repeats: 'yearly', length_days: 353 },
    ],
    ['a once entry of 367 days', { length_days: 367 }],
    ['a once entry up to 2200-12-31', { start_date: '1970-01-01', length_days: 84_371 }],
    [
      'a yearly entry of 4 days from 2200-12-30',
      { start_date: '2200-12-30', length_days: 4, repeats: 'yearly' },
    ],
    ['a name of 100 characters', { name_en: 'a'.repeat(100) }],
  ] as const)('accepts %s', async (_name, row) => {
    await insertRow(await emptyTenant(), row);
  });
});

describe('the shortest working day in the database (migration 0052)', () => {
  const t = useTestDeps();

  async function tenantWithWeek(end: string) {
    const { id } = await t.deps.db
      .insertInto('tenants')
      .values({ name: 'Hours', created_at: at })
      .returning('id')
      .executeTakeFirstOrThrow();
    await t.deps.db
      .insertInto('working_calendars')
      .values({
        tenant_id: id,
        time_zone: 'Asia/Riyadh',
        work_days: ['sunday'],
        working_start: '09:59',
        working_end: end,
        updated_at: at,
      })
      .execute();
    return id;
  }

  const insertEntry = (tenantId: string, hours: { start: string; end: string } | null) =>
    t.deps.db
      .insertInto('calendar_days')
      .values({
        tenant_id: tenantId,
        kind: hours ? 'seasonal_hours' : 'holiday',
        name_ar: 'دوام',
        name_en: 'Hours',
        start_date: '2027-05-04',
        length_days: 1,
        repeats: 'once',
        hours_start: hours?.start ?? null,
        hours_end: hours?.end ?? null,
      })
      .execute();

  it('refuses a week of 59 minutes by name and stores one of 60', async () => {
    await expect(tenantWithWeek('10:58')).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: 'working_calendars_shortest_day',
    });
    await tenantWithWeek('10:59');
  });

  it('refuses seasonal hours of 59 minutes by name, and stores 60 and a holiday', async () => {
    const tenantId = await tenantWithWeek('10:59');

    await expect(insertEntry(tenantId, { start: '09:59', end: '10:58' })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: 'calendar_days_shortest_hours',
    });
    await insertEntry(tenantId, { start: '09:59', end: '10:59' });
    await insertEntry(tenantId, null);
  });
});

/*
 * 0052 meeting rows stored before it (T16): a row under an hour stops the file whole, so the
 * company's owner sets longer hours; nothing is lengthened and no constraint stays behind.
 */
describe('0052 on stored hours', () => {
  async function storeWeek(client: pg.Client, end: string) {
    const tenantId = await insertTenantRow(client, 'Stored');
    await insertWeek(client, tenantId);
    await client.query(
      "UPDATE working_calendars SET working_start = '09:59', working_end = $2 WHERE tenant_id = $1",
      [tenantId, end],
    );
    return tenantId;
  }

  const storeSeason = (client: pg.Client, tenantId: string, end: string) =>
    client.query(
      `INSERT INTO calendar_days
         (tenant_id, kind, name_ar, name_en, start_date, length_days, repeats, hours_start, hours_end)
       VALUES ($1, 'seasonal_hours', 'دوام', 'Hours', '2027-05-04', 1, 'once', '09:59', $2)`,
      [tenantId, end],
    );

  const stored = async (client: pg.Client) => ({
    weeks: (await client.query('SELECT working_start, working_end FROM working_calendars')).rows,
    seasons: (await client.query('SELECT hours_start, hours_end FROM calendar_days')).rows,
  });

  const constraints = async (client: pg.Client) =>
    (
      await client.query(
        `SELECT conname FROM pg_constraint
          WHERE conname IN ('working_calendars_shortest_day', 'calendar_days_shortest_hours')
          ORDER BY conname`,
      )
    ).rows.map((row) => row.conname);

  describe('a week of 59 minutes', () => {
    const old = oldDatabase('0052');

    it('stops on working_calendars_shortest_day and changes nothing', async () => {
      await storeWeek(old.client, '10:58');

      await expect(shortestDayUpgrade(old)).rejects.toMatchObject({
        cause: { code: CHECK_VIOLATION, constraint: 'working_calendars_shortest_day' },
      });

      expect(await stored(old.client)).toEqual({
        weeks: [{ working_start: '09:59', working_end: '10:58' }],
        seasons: [],
      });
      expect(await constraints(old.client)).toEqual([]);
    });
  });

  describe('a season of 59 minutes', () => {
    const old = oldDatabase('0052');

    it('stops on calendar_days_shortest_hours and changes nothing', async () => {
      const tenantId = await storeWeek(old.client, '10:59');
      await storeSeason(old.client, tenantId, '10:58');

      await expect(shortestDayUpgrade(old)).rejects.toMatchObject({
        cause: { code: CHECK_VIOLATION, constraint: 'calendar_days_shortest_hours' },
      });

      expect(await stored(old.client)).toEqual({
        weeks: [{ working_start: '09:59', working_end: '10:59' }],
        seasons: [{ hours_start: '09:59', hours_end: '10:58' }],
      });
      expect(await constraints(old.client)).toEqual([]);
    });
  });

  describe('a week and a season of 60 minutes', () => {
    const old = oldDatabase('0052');

    it('applies, with both constraints', async () => {
      const tenantId = await storeWeek(old.client, '10:59');
      await storeSeason(old.client, tenantId, '10:59');

      expect((await shortestDayUpgrade(old)).applied).toEqual(['0052_shortest_working_day.sql']);
      expect(await constraints(old.client)).toEqual([
        'calendar_days_shortest_hours',
        'working_calendars_shortest_day',
      ]);
    });
  });
});
