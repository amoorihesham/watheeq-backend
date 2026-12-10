import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { addRequester, makeTenant } from '../../test/support/tenant.ts';
import { rolesWith } from '../core/permissions.ts';
import type { Db } from '../platform/db/db.ts';
import type { DB } from '../platform/db/schema.ts';
import { allocateReference, findAssignableUser, insertRequest } from './queries.ts';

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

describe('accept columns', () => {
  const ACCEPTED_AT = new Date(DEMO_INSTANT.getTime() + 60 * 60_000);

  async function waitingRequest() {
    const db = t.deps.db;
    const acme = await makeTenant(t.deps);
    const reference = await allocateReference(db, acme.tenantId, DEMO_INSTANT);
    const request = await insertRequest(db, newRequest(acme.tenantId, acme.gc.id, reference));
    const update = (values: {
      state?: 'waiting_triage' | 'open';
      handler_id?: string | null;
      accepted_at?: Date | null;
      sla_minutes?: number | null;
    }) =>
      db
        .updateTable('requests')
        .set(values)
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', request.id)
        .execute();
    return { acme, update };
  }

  it('accepts an open request with a handler, accepted_at, and sla_minutes', async () => {
    const { acme, update } = await waitingRequest();
    await expect(
      update({
        state: 'open',
        handler_id: acme.handlerOne.id,
        accepted_at: ACCEPTED_AT,
        sla_minutes: 5400,
      }),
    ).resolves.toBeDefined();
  });

  it.each([
    ['handler_id', { handler_id: null }],
    ['accepted_at', { accepted_at: null }],
    ['sla_minutes', { sla_minutes: null }],
  ] as const)('refuses an open request without %s', async (_, missing) => {
    const { acme, update } = await waitingRequest();
    await expect(
      update({
        state: 'open',
        handler_id: acme.handlerOne.id,
        accepted_at: ACCEPTED_AT,
        sla_minutes: 5400,
        ...missing,
      }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('refuses an open request with none of the three', async () => {
    const { update } = await waitingRequest();
    await expect(update({ state: 'open' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'requests_open_is_accepted',
    });
  });

  it('refuses a request waiting for triage that carries the three', async () => {
    const { acme, update } = await waitingRequest();
    await expect(
      update({ handler_id: acme.handlerOne.id, accepted_at: ACCEPTED_AT, sla_minutes: 5400 }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'requests_triage_is_unaccepted' });
  });

  it('refuses an acceptance before the submission', async () => {
    const { acme, update } = await waitingRequest();
    await expect(
      update({
        state: 'open',
        handler_id: acme.handlerOne.id,
        accepted_at: new Date(DEMO_INSTANT.getTime() - 60_000),
        sla_minutes: 5400,
      }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'requests_accepted_after_submitted' });
  });
});

describe('findAssignableUser', () => {
  const WORKERS = rolesWith('request.work');
  // The read takes a row lock, so it needs a transaction, as every command that calls it has.
  const assignable = (tenantId: string, userId: string) =>
    t.deps.db
      .transaction()
      .execute((tx) => findAssignableUser(tx, tenantId, userId, WORKERS, DEMO_INSTANT));

  it('finds a handler and the GC', async () => {
    const acme = await makeTenant(t.deps);
    expect(await assignable(acme.tenantId, acme.handlerOne.id)).toEqual({
      id: acme.handlerOne.id,
    });
    expect(await assignable(acme.tenantId, acme.gc.id)).toEqual({ id: acme.gc.id });
  });

  it('does not find a requester or a Tenant-Admin', async () => {
    const acme = await makeTenant(t.deps);
    const requester = await addRequester(t.deps, acme, 'Rana');
    expect(await assignable(acme.tenantId, requester.id)).toBeUndefined();
    expect(await assignable(acme.tenantId, acme.tenantAdmin.id)).toBeUndefined();
  });

  it('does not find a deactivated handler', async () => {
    const acme = await makeTenant(t.deps);
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', acme.handlerTwo.id)
      .execute();
    expect(await assignable(acme.tenantId, acme.handlerTwo.id)).toBeUndefined();
  });

  it('does not find an erased handler, even one whose status was left active', async () => {
    const acme = await makeTenant(t.deps);
    await t.deps.db
      .updateTable('users')
      .set({ name: null, email: null, password_hash: null, erased_at: DEMO_INSTANT })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', acme.handlerTwo.id)
      .execute();
    expect(await assignable(acme.tenantId, acme.handlerTwo.id)).toBeUndefined();
  });

  it("does not find another tenant's handler", async () => {
    const acme = await makeTenant(t.deps);
    const globex = await makeTenant(t.deps);
    expect(await assignable(acme.tenantId, globex.handlerOne.id)).toBeUndefined();
  });
});

describe('reject columns', () => {
  const REJECTED_AT = new Date(DEMO_INSTANT.getTime() + 60 * 60_000);

  async function waitingRequest() {
    const db = t.deps.db;
    const acme = await makeTenant(t.deps);
    const reference = await allocateReference(db, acme.tenantId, DEMO_INSTANT);
    const request = await insertRequest(db, newRequest(acme.tenantId, acme.gc.id, reference));
    const update = (values: {
      state?: 'waiting_triage' | 'open' | 'rejected';
      handler_id?: string;
      accepted_at?: Date;
      sla_minutes?: number;
      rejection_reason?: string | null;
      rejected_at?: Date | null;
    }) =>
      db
        .updateTable('requests')
        .set(values)
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', request.id)
        .execute();
    return { acme, update };
  }

  it('accepts a rejected request with a reason and its time', async () => {
    const { update } = await waitingRequest();
    await expect(
      update({ state: 'rejected', rejection_reason: 'HR question.', rejected_at: REJECTED_AT }),
    ).resolves.toBeDefined();
  });

  it('refuses a rejected request without a reason', async () => {
    const { update } = await waitingRequest();
    await expect(update({ state: 'rejected' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'requests_rejected_has_reason',
    });
  });

  it('refuses a reason on a request that is not rejected', async () => {
    const { update } = await waitingRequest();
    await expect(
      update({ rejection_reason: 'HR question.', rejected_at: REJECTED_AT }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'requests_rejected_has_reason' });
  });

  it.each([
    ['blank', ''],
    ['untrimmed', ' HR question. '],
    ['over 2000 characters', 'x'.repeat(2001)],
  ])('refuses a %s reason', async (_, reason) => {
    const { update } = await waitingRequest();
    await expect(
      update({ state: 'rejected', rejection_reason: reason, rejected_at: REJECTED_AT }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('refuses a rejected request that was accepted', async () => {
    const { acme, update } = await waitingRequest();
    await expect(
      update({
        state: 'rejected',
        rejection_reason: 'HR question.',
        rejected_at: REJECTED_AT,
        handler_id: acme.handlerOne.id,
        accepted_at: REJECTED_AT,
        sla_minutes: 5400,
      }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'requests_rejected_is_unaccepted' });
  });
});

describe('close columns', () => {
  const ACCEPTED_AT = new Date(DEMO_INSTANT.getTime() + 60 * 60_000);
  const CLOSED_AT = new Date(DEMO_INSTANT.getTime() + 2 * 60 * 60_000);

  async function waitingRequest() {
    const db = t.deps.db;
    const acme = await makeTenant(t.deps);
    const reference = await allocateReference(db, acme.tenantId, DEMO_INSTANT);
    const request = await insertRequest(db, newRequest(acme.tenantId, acme.gc.id, reference));
    const update = (values: {
      state?: 'waiting_triage' | 'open' | 'closed';
      stage_key?: string;
      handler_id?: string;
      accepted_at?: Date;
      sla_minutes?: number;
      closed_at?: Date | null;
      outcome?: 'completed' | 'withdrawn' | null;
    }) =>
      db
        .updateTable('requests')
        .set(values)
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', request.id)
        .execute();
    const accepted = {
      handler_id: acme.handlerOne.id,
      accepted_at: ACCEPTED_AT,
      sla_minutes: 5400,
    };
    return { update, accepted };
  }

  const closed = { state: 'closed', stage_key: 'closed', closed_at: CLOSED_AT } as const;

  it.each(['completed', 'withdrawn'] as const)(
    'accepts an accepted request closed as %s',
    async (outcome) => {
      const { update, accepted } = await waitingRequest();
      await expect(update({ ...accepted, ...closed, outcome })).resolves.toBeDefined();
    },
  );

  it('accepts a request withdrawn in triage, which was never accepted', async () => {
    const { update } = await waitingRequest();
    await expect(update({ ...closed, outcome: 'withdrawn' })).resolves.toBeDefined();
  });

  it('refuses a closed request without an outcome', async () => {
    const { update, accepted } = await waitingRequest();
    await expect(update({ ...accepted, ...closed })).rejects.toMatchObject({
      code: '23514',
      constraint: 'requests_closed_has_outcome',
    });
  });

  it('refuses a closed request without its closing time', async () => {
    const { update, accepted } = await waitingRequest();
    await expect(
      update({ ...accepted, ...closed, closed_at: null, outcome: 'completed' }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'requests_closed_has_outcome' });
  });

  it('refuses an open request that has an outcome', async () => {
    const { update, accepted } = await waitingRequest();
    await expect(
      update({ ...accepted, state: 'open', outcome: 'completed' }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'requests_closed_has_outcome' });
  });

  it('refuses a request waiting for triage that has a closing time', async () => {
    const { update } = await waitingRequest();
    await expect(update({ closed_at: CLOSED_AT })).rejects.toMatchObject({
      code: '23514',
      constraint: 'requests_closed_has_outcome',
    });
  });

  it('refuses completed on a request that was never accepted', async () => {
    const { update } = await waitingRequest();
    await expect(update({ ...closed, outcome: 'completed' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'requests_completed_was_accepted',
    });
  });

  it('refuses a closed request whose stage is not closed', async () => {
    const { update, accepted } = await waitingRequest();
    await expect(
      update({ ...accepted, ...closed, stage_key: 'approval', outcome: 'completed' }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'requests_closed_stage' });
  });

  it('refuses the closed stage on a request that is not closed', async () => {
    const { update, accepted } = await waitingRequest();
    await expect(update({ ...accepted, state: 'open', stage_key: 'closed' })).rejects.toMatchObject(
      { code: '23514', constraint: 'requests_closed_stage' },
    );
  });

  it('refuses a closing before the submission', async () => {
    // Never accepted, so only the submission can be the time it is too early for.
    const { update } = await waitingRequest();
    await expect(
      update({
        ...closed,
        closed_at: new Date(DEMO_INSTANT.getTime() - 60_000),
        outcome: 'withdrawn',
      }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'requests_closed_after_submitted' });
  });

  it('refuses a closing before the acceptance', async () => {
    const { update, accepted } = await waitingRequest();
    await expect(
      update({
        ...accepted,
        ...closed,
        closed_at: new Date(ACCEPTED_AT.getTime() - 1_000),
        outcome: 'completed',
      }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'requests_closed_after_accepted' });
  });
});
