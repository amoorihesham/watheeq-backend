import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import type { Db } from '../platform/db/db.ts';
import type { DB } from '../platform/db/schema.ts';
import { allocateReference, insertRequest } from './queries.ts';

const t = useTestDeps();
const SUBMISSIONS = 20;

function newRequest(
  tenantId: string,
  requesterId: string,
  reference: { year: number; number: number },
) {
  return {
    tenantId,
    reference,
    requesterId,
    loggedBy: null,
    channel: null,
    state: 'waiting_triage' as const,
    serviceType: 'legal_opinion' as const,
    definitionVersion: 1,
    stageKey: 'new',
    noticeMinutes: 240,
    priority: 'normal' as const,
    urgentReason: null,
    subject: 'Subject',
    description: 'Description',
    submittedAt: DEMO_INSTANT,
  };
}

describe('request references', () => {
  // The app's pool holds 10 connections; this one holds 20 so that every submission below
  // really has its own connection and its own transaction open at the same moment.
  let wide: Db;
  beforeAll(() => {
    wide = new Kysely<DB>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: t.url, max: SUBMISSIONS }),
      }),
    });
  });
  afterAll(async () => {
    await wide.destroy();
  });

  it('gives 20 simultaneous submissions 20 distinct, consecutive references', async () => {
    const acme = await makeTenant(t.deps);

    // A barrier: no transaction asks for its number until all 20 have opened, so all 20 reach
    // the counter together. Without the row lock they would all read the same last_number.
    let opened = 0;
    let release: () => void = () => {};
    const everyoneOpen = new Promise<void>((resolve) => {
      release = resolve;
    });

    const references = await Promise.all(
      Array.from({ length: SUBMISSIONS }, () =>
        wide.transaction().execute(async (tx) => {
          if (++opened === SUBMISSIONS) release();
          await everyoneOpen;
          const reference = await allocateReference(tx, acme.tenantId, DEMO_INSTANT);
          const request = await insertRequest(tx, newRequest(acme.tenantId, acme.gc.id, reference));
          return request.reference;
        }),
      ),
    );

    const expected = Array.from(
      { length: SUBMISSIONS },
      (_, i) => `2026-${String(i + 1).padStart(4, '0')}`,
    );
    expect([...references].sort()).toEqual(expected);
  });

  it('counts per tenant and restarts each Riyadh year', async () => {
    const one = await makeTenant(t.deps);
    const two = await makeTenant(t.deps);
    const db = t.deps.db;
    const last2026 = new Date('2026-12-31T20:59:59Z');
    const first2027 = new Date('2026-12-31T21:00:00Z');

    expect(await allocateReference(db, one.tenantId, last2026)).toEqual({ year: 2026, number: 1 });
    expect(await allocateReference(db, one.tenantId, last2026)).toEqual({ year: 2026, number: 2 });
    expect(await allocateReference(db, one.tenantId, first2027)).toEqual({ year: 2027, number: 1 });
    expect(await allocateReference(db, two.tenantId, last2026)).toEqual({ year: 2026, number: 1 });
  });

  it('leaves no gap when a submission rolls back', async () => {
    const acme = await makeTenant(t.deps);
    const db = t.deps.db;

    await expect(
      db.transaction().execute(async (tx) => {
        await allocateReference(tx, acme.tenantId, DEMO_INSTANT);
        throw new Error('submission refused');
      }),
    ).rejects.toThrow('submission refused');

    expect(await allocateReference(db, acme.tenantId, DEMO_INSTANT)).toEqual({
      year: 2026,
      number: 1,
    });
  });

  it('formats the reference with at least 4 digits and grows past 9999', async () => {
    const acme = await makeTenant(t.deps);
    const db = t.deps.db;
    await db
      .insertInto('request_counters')
      .values({ tenant_id: acme.tenantId, year: 2026, last_number: 9998 })
      .execute();

    const nine = await insertRequest(
      db,
      newRequest(
        acme.tenantId,
        acme.gc.id,
        await allocateReference(db, acme.tenantId, DEMO_INSTANT),
      ),
    );
    const ten = await insertRequest(
      db,
      newRequest(
        acme.tenantId,
        acme.gc.id,
        await allocateReference(db, acme.tenantId, DEMO_INSTANT),
      ),
    );
    expect([nine.reference, ten.reference]).toEqual(['2026-9999', '2026-10000']);
  });
});

describe('request and attachment links', () => {
  it('refuses an attachment linked to a request of another tenant', async () => {
    const db = t.deps.db;
    const acme = await makeTenant(t.deps);
    const globex = await makeTenant(t.deps);
    const reference = await allocateReference(db, globex.tenantId, DEMO_INSTANT);
    const request = await insertRequest(db, newRequest(globex.tenantId, globex.gc.id, reference));
    const attachment = await db
      .insertInto('attachments')
      .values({
        tenant_id: acme.tenantId,
        uploaded_by: acme.gc.id,
        filename: 'a.pdf',
        content_type: 'application/pdf',
        size_bytes: 10,
        storage_key: 'link-test-key',
        uploaded_at: DEMO_INSTANT,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await expect(
      db
        .updateTable('attachments')
        .set({ request_id: request.id })
        .where('id', '=', attachment.id)
        .execute(),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('refuses a request whose requester belongs to another tenant', async () => {
    const db = t.deps.db;
    const acme = await makeTenant(t.deps);
    const globex = await makeTenant(t.deps);
    const reference = await allocateReference(db, acme.tenantId, DEMO_INSTANT);
    await expect(
      insertRequest(db, newRequest(acme.tenantId, globex.gc.id, reference)),
    ).rejects.toMatchObject({ code: '23503' });
  });
});
