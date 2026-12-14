import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { seedSection } from '../../test/support/sections.ts';
import { addRequester, addUser, makeTenant } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { acceptRequest } from './commands/accept-request.ts';
import { closeRequest } from './commands/close-request.ts';
import { createRequest } from './commands/create-request.ts';
import { listRequests } from './list-requests.ts';
import { allocateReference, insertRequest } from './queries.ts';

const t = useTestDeps();
const MINUTE = 60_000;

function actorOf(tenantId: string, userId: string, role: Role): Actor {
  return { tenantId, userId, roles: [role], permissions: permissionsOf([role]) };
}

/** A request in triage, submitted at `submittedAt` with `noticeMinutes` of notice. */
async function submit(
  tenantId: string,
  requesterId: string,
  {
    submittedAt = DEMO_INSTANT,
    noticeMinutes = 480,
    serviceType = 'legal_opinion',
  }: {
    submittedAt?: Date;
    noticeMinutes?: number;
    serviceType?: 'legal_opinion' | 'contract_review';
  } = {},
) {
  const reference = await allocateReference(t.deps.db, tenantId, submittedAt);
  const { id } = await insertRequest(t.deps.db, {
    tenantId,
    reference,
    requesterId,
    loggedBy: null,
    channel: null,
    state: 'waiting_triage',
    serviceType,
    definitionVersion: 1,
    stageKey: 'new',
    noticeMinutes,
    priority: 'normal',
    urgentReason: null,
    subject: 'Subject',
    description: 'Description',
    submittedAt,
  });
  return id;
}

/** Every page of a list, following `nextCursor` until it is null. */
async function allPages(actor: Actor, query: Parameters<typeof listRequests>[2]) {
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = await listRequests(t.deps, actor, { ...query, ...(cursor ? { cursor } : {}) });
    pages.push(page.items.map((item) => item.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return pages;
}

describe('listRequests paging', () => {
  let tenant: Awaited<ReturnType<typeof makeTenant>>;
  let gc: Actor;
  const ids: string[] = [];

  beforeAll(async () => {
    tenant = await makeTenant(t.deps);
    gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    const sara = await addRequester(t.deps, tenant, 'Sara');
    // 30 requests a minute apart, oldest first; the last two share an instant to test the tiebreak.
    for (let i = 0; i < 30; i++) {
      const submittedAt = new Date(DEMO_INSTANT.getTime() - (30 - Math.min(i, 28)) * MINUTE);
      ids.push(await submit(tenant.tenantId, sara.id, { submittedAt }));
    }
  });

  it.each([
    ['newest first', undefined],
    ['the triage queue', 'triage' as const],
  ])('pages 30 requests into 25 and 5 with no duplicates: %s', async (_name, queue) => {
    const pages = await allPages(gc, queue ? { queue } : {});

    expect(pages.map((page) => page.length)).toEqual([25, 5]);
    expect(new Set(pages.flat())).toEqual(new Set(ids));
  });

  it('orders a list newest first by submission', async () => {
    const [first] = await allPages(gc, { limit: 100 });
    const newestFirst = [...ids].reverse();
    // The two that share an instant are ordered by ID, so compare them as a pair.
    expect(first?.slice(2)).toEqual(newestFirst.slice(2));
    expect(new Set(first?.slice(0, 2))).toEqual(new Set(newestFirst.slice(0, 2)));
  });

  it('neither repeats nor skips a request when a new one arrives between pages', async () => {
    const first = await listRequests(t.deps, gc, { limit: 10 });
    const late = await addRequester(t.deps, tenant, `Late${randomUUID().slice(0, 8)}`);
    const arrived = await submit(tenant.tenantId, late.id, {
      submittedAt: new Date(DEMO_INSTANT.getTime() + MINUTE),
    });

    const second = await listRequests(t.deps, gc, { limit: 10, cursor: String(first.nextCursor) });

    const seen = [...first.items, ...second.items].map((item) => item.id);
    expect(new Set(seen).size).toBe(20);
    expect(seen).not.toContain(arrived);
    expect(new Set(seen)).toEqual(new Set([...ids].reverse().slice(0, 20)));

    await t.deps.db.deleteFrom('requests').where('id', '=', arrived).execute();
  });

  it('refuses a cursor that is not one of ours, and one from the other order', async () => {
    const newest = await listRequests(t.deps, gc, { limit: 5 });
    // A real cursor, so the refusal below is about its order and not about "null".
    expect(newest.nextCursor).toEqual(expect.any(String));
    const expected = {
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'cursor', code: 'invalid_value' }],
    };

    for (const cursor of ['garbage', Buffer.from('{"o":"newest"}').toString('base64url')]) {
      await expect(listRequests(t.deps, gc, { cursor })).rejects.toMatchObject(expected);
    }
    await expect(
      listRequests(t.deps, gc, { queue: 'triage', cursor: String(newest.nextCursor) }),
    ).rejects.toMatchObject(expected);
  });
});

describe('listRequests triage order', () => {
  it('puts the soonest notice deadline first, not the oldest submission', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    // Sunday: a normal request at 08:00 Riyadh (deadline 16:00), an urgent one at 10:00 (12:00).
    const normal = await submit(tenant.tenantId, sara.id, {
      submittedAt: new Date('2026-11-08T05:00:00Z'),
      noticeMinutes: 480,
    });
    const urgent = await submit(tenant.tenantId, sara.id, {
      submittedAt: new Date('2026-11-08T07:00:00Z'),
      noticeMinutes: 120,
    });

    const page = await listRequests(t.deps, gc, { queue: 'triage' });

    expect(page.items.map((item) => [item.id, item.clock?.deadlineAt])).toEqual([
      [urgent, '2026-11-08T09:00:00.000Z'],
      [normal, '2026-11-08T13:00:00.000Z'],
    ]);
  });
});

describe('listRequests filters and access', () => {
  let tenant: Awaited<ReturnType<typeof makeTenant>>;
  let sara: Awaited<ReturnType<typeof addRequester>>;
  let saraRequest: string;
  let khalidReview: string;

  beforeAll(async () => {
    tenant = await makeTenant(t.deps);
    sara = await addRequester(t.deps, tenant, 'Sara');
    const khalid = await addRequester(t.deps, tenant, 'Khalid');
    saraRequest = await submit(tenant.tenantId, sara.id);
    khalidReview = await submit(tenant.tenantId, khalid.id, { serviceType: 'contract_review' });
    // Another tenant's request must never show up.
    const other = await makeTenant(t.deps);
    await submit(other.tenantId, (await addRequester(t.deps, other, 'Omar')).id);
  });

  it('refuses a requester the triage queue', async () => {
    const actor = actorOf(tenant.tenantId, sara.id, 'requester');
    await expect(listRequests(t.deps, actor, { queue: 'triage' })).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'forbidden',
    });
  });

  it('gives a requester only their own requests, with no clock', async () => {
    const actor = actorOf(tenant.tenantId, sara.id, 'requester');
    const page = await listRequests(t.deps, actor, {});

    expect(page.items.map((item) => [item.id, item.clock])).toEqual([[saraRequest, null]]);
  });

  it('filters by service type within the tenant', async () => {
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    const page = await listRequests(t.deps, gc, { serviceType: 'contract_review' });

    expect(page.items.map((item) => item.id)).toEqual([khalidReview]);
  });

  it('shows an unassigned handler nothing in triage, and nothing assigned to them', async () => {
    const handler = actorOf(tenant.tenantId, tenant.handlerOne.id, 'handler');

    for (const queue of ['triage', 'assigned_to_me'] as const) {
      expect((await listRequests(t.deps, handler, { queue })).items).toEqual([]);
    }
    expect(
      (
        await listRequests(t.deps, actorOf(tenant.tenantId, tenant.gc.id, 'gc'), {
          handlerId: tenant.handlerOne.id,
        })
      ).items,
    ).toEqual([]);
  });

  it('lists a closed request to the GC with no clock, in the shape the contract declares', async () => {
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    const handler = actorOf(tenant.tenantId, tenant.handlerOne.id, 'handler');
    const id = await submit(tenant.tenantId, sara.id);
    await acceptRequest(t.deps, gc, id, { handlerId: handler.userId });
    await closeRequest(t.deps, handler, id, { outcome: 'withdrawn' });

    const page = await listRequests(t.deps, gc, { queue: 'closed' });

    expect(page.items.map((item) => [item.id, item.state, item.clock])).toEqual([
      [id, 'closed', null],
    ]);
    assertMatchesContract('listRequests', {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(page),
    });
  });
});

// Guard: `listRequests` starts at `visibleRequests`, so the section clause decides which requests
// reach a section manager's list. Another section's requests and an investigation of the
// manager's own handler must stay out, in every queue.
describe('listRequests for a section manager (visibility, T9)', () => {
  let manager: Actor;
  let own: string;

  beforeAll(async () => {
    const tenant = await makeTenant(t.deps);
    const mona = await addUser(t.deps, tenant, 'MonaList', 'section_manager');
    const hana = await addUser(t.deps, tenant, 'HanaList', 'handler');
    const hadi = await addUser(t.deps, tenant, 'HadiList', 'handler');
    await seedSection(t.deps, tenant.tenantId, 'List own', {
      managerId: mona.id,
      handlerIds: [hana.id],
    });
    await seedSection(t.deps, tenant.tenantId, 'List other', { handlerIds: [hadi.id] });
    manager = {
      tenantId: tenant.tenantId,
      userId: mona.id,
      roles: ['section_manager'],
      permissions: permissionsOf(['section_manager']),
    };
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    const logged = async (
      kind: string,
      serviceType: 'legal_opinion' | 'investigation',
      handlerId: string,
    ) =>
      (
        await createRequest(t.deps, gc, {
          serviceType,
          priority: 'normal',
          urgentReason: null,
          subject: `List ${kind}`,
          description: 'Logged on a call.',
          attachmentIds: [],
          onBehalfOf: {
            email: `${kind}@${tenant.domain}`,
            name: `Caller ${kind}`,
            channel: 'call',
          },
          acceptNow: { handlerId },
        })
      ).id;
    own = await logged('own', 'legal_opinion', hana.id);
    await logged('other', 'legal_opinion', hadi.id);
    await logged('investigation', 'investigation', hana.id);
  });

  it('lists the requests of their section and neither another section nor an investigation', async () => {
    for (const queue of [undefined, 'open'] as const) {
      const page = await listRequests(t.deps, manager, queue ? { queue } : {});
      expect(page.items.map((item) => item.id)).toEqual([own]);
    }
  });
});
