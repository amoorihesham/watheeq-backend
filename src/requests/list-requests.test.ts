import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { submitRequest } from '../../test/support/requests.ts';
import { type ApprovalFixture, makeApprovalFixture } from '../../test/support/section-approval.ts';
import {
  plantRequestInSameSectionOfAnotherTenant,
  seedSection,
} from '../../test/support/sections.ts';
import { addRequester, addUser, makeTenant } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { acceptRequest } from './commands/accept-request.ts';
import { approveRequest } from './commands/approve-request.ts';
import { closeRequest } from './commands/close-request.ts';
import { createRequest } from './commands/create-request.ts';
import { postMessage } from './commands/post-message.ts';
import { rejectRequest } from './commands/reject-request.ts';
import { listRequests } from './list-requests.ts';
import { allocateReference, insertRequest } from './queries.ts';
import { getRequestDetail } from './request-detail.ts';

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

  it("keeps a handler's closed request in assigned_to_me, with no clock", async () => {
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    const handler = actorOf(tenant.tenantId, tenant.handlerOne.id, 'handler');
    const id = await submit(tenant.tenantId, sara.id);
    await acceptRequest(t.deps, gc, id, { handlerId: handler.userId });
    await closeRequest(t.deps, handler, id, { outcome: 'withdrawn' });

    const page = await listRequests(t.deps, handler, { queue: 'assigned_to_me' });

    expect(page.items.map((item) => [item.id, item.state, item.clock])).toContainEqual([
      id,
      'closed',
      null,
    ]);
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

// Guard: the section set (`sectionSetRequests` in section-set.ts, chosen by `findSectionScope`)
// replaces the visibility builder for the figure queues of a caller whose scope is a section.
describe('listRequests for a section manager (the section set, T14)', () => {
  let manager: Actor;
  let gc: Actor;
  let tenantId: string;
  let domain: string;
  const ids: Record<string, string> = {};
  const people: Record<string, string> = {};

  beforeAll(async () => {
    const tenant = await makeTenant(t.deps);
    tenantId = tenant.tenantId;
    domain = tenant.domain;
    const mona = await addUser(t.deps, tenant, 'MonaSet', 'section_manager');
    const hana = await addUser(t.deps, tenant, 'HanaSet', 'handler');
    const hadi = await addUser(t.deps, tenant, 'HadiSet', 'handler');
    const omar = await addUser(t.deps, tenant, 'OmarSet', 'handler');
    const ivy = await addUser(t.deps, tenant, 'IvySet', 'handler');
    Object.assign(people, { mona: mona.id, hana: hana.id, omar: omar.id, ivy: ivy.id });
    const own = await seedSection(t.deps, tenantId, 'Set own', {
      managerId: mona.id,
      handlerIds: [hana.id, omar.id],
    });
    const other = await seedSection(t.deps, tenantId, 'Set other', { handlerIds: [hadi.id] });
    manager = actorOf(tenantId, mona.id, 'section_manager');
    gc = actorOf(tenantId, tenant.gc.id, 'gc');
    const logged = async (
      kind: string,
      handlerId: string,
      serviceType: 'legal_opinion' | 'investigation' = 'legal_opinion',
    ) => {
      ids[kind] = (
        await createRequest(t.deps, gc, {
          serviceType,
          priority: 'normal',
          urgentReason: null,
          subject: `Set ${kind}`,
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
    };
    await logged('running', hana.id);
    await logged('moved', omar.id);
    await logged('early', ivy.id);
    await logged('closed', hana.id);
    await logged('court', hana.id);
    await logged('asked', hana.id);
    await logged('otherSection', hadi.id);
    await logged('noStamp', mona.id);
    await logged('wrongStamp', mona.id);
    await logged('investigation', hana.id, 'investigation');
    await logged('closedNoStamp', mona.id);
    await closeRequest(t.deps, actorOf(tenantId, hana.id, 'handler'), ids.closed as string, {
      outcome: 'withdrawn',
    });
    await closeRequest(t.deps, manager, ids.closedNoStamp as string, { outcome: 'withdrawn' });
    for (const [kind, pause] of [
      ['court', { kind: 'court', next_hearing_date: '2026-12-01', question_message_id: null }],
      ['asked', { kind: 'requester', next_hearing_date: null, question_message_id: 'ask' }],
    ] as const) {
      let questionId: string | null = null;
      if (pause.question_message_id) {
        questionId = (
          await t.deps.db
            .insertInto('messages')
            .values({
              tenant_id: tenantId,
              request_id: ids[kind] as string,
              author_id: hana.id,
              kind: 'question',
              body: 'Which contract?',
              answers_message_id: null,
              send_back_from_stage_key: null,
              send_back_to_stage_key: null,
              created_at: DEMO_INSTANT,
            })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id;
      }
      await t.deps.db
        .insertInto('clock_pauses')
        .values({
          tenant_id: tenantId,
          request_id: ids[kind] as string,
          kind: pause.kind,
          started_at: DEMO_INSTANT,
          ended_at: null,
          next_hearing_date: pause.next_hearing_date,
          question_message_id: questionId,
        })
        .execute();
    }
    // Omar moves to the other section after his request was stamped; Ivy joins the manager's
    // section after hers was stamped with nothing; the manager's own two have a missing and a
    // foreign stamp.
    await t.deps.db
      .updateTable('section_members')
      .set({ section_id: other })
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', omar.id)
      .execute();
    await t.deps.db
      .insertInto('section_members')
      .values({ tenant_id: tenantId, user_id: ivy.id, section_id: own, is_manager: false })
      .execute();
    await t.deps.db
      .updateTable('requests')
      .set({ section_id: null })
      .where('id', 'in', [ids.noStamp as string, ids.closedNoStamp as string])
      .execute();
    await t.deps.db
      .updateTable('requests')
      .set({ section_id: other })
      .where('id', '=', ids.wrongStamp as string)
      .execute();
    // A request of the manager's own still waiting for triage: visible to them, but in no set.
    const waiting = await submitRequest(t.deps, tenant, 'WaitingSet');
    await t.deps.db
      .updateTable('requests')
      .set({ requester_id: mona.id })
      .where('id', '=', waiting.id)
      .execute();
  });

  const listed = async (actor: Actor, query: Parameters<typeof listRequests>[2]) =>
    (await listRequests(t.deps, actor, query)).items.map((item) => item.id).sort();
  const idsOfKinds = (...kinds: string[]) => kinds.map((kind) => ids[kind] as string).sort();

  // A table a person can check: each queue and the requests the stamped set puts in it.
  it.each([
    ['open', ['running', 'moved', 'court', 'asked']],
    ['paused_court', ['court']],
    ['paused_requester', ['asked']],
    ['closed', ['closed']],
    ['triage', []],
    ['at_risk', []],
    ['overdue', []],
  ] as const)('holds exactly the stamped set in %s', async (queue, kinds) => {
    expect(await listed(manager, { queue })).toEqual(idsOfKinds(...kinds));
  });

  it('keeps what they handle outside the set, and their investigation, in assigned_to_me only', async () => {
    expect(await listed(manager, { queue: 'assigned_to_me' })).toEqual(
      idsOfKinds('noStamp', 'wrongStamp', 'closedNoStamp'),
    );
    expect(await listed(manager, { queue: 'open' })).not.toContain(ids.noStamp);
    expect(await listed(manager, { queue: 'open' })).not.toContain(ids.wrongStamp);
  });

  it('narrows by handlerId within the set, a handler who moved away included', async () => {
    expect(await listed(manager, { queue: 'open', handlerId: people.omar as string })).toEqual(
      idsOfKinds('moved'),
    );
    expect(await listed(manager, { queue: 'open', handlerId: people.ivy as string })).toEqual([]);
  });

  it('leaves the GC with every open request, and a manager of no section with what they handle', async () => {
    expect(await listed(gc, { queue: 'open' })).toEqual(
      idsOfKinds(
        'running',
        'moved',
        'early',
        'court',
        'asked',
        'otherSection',
        'noStamp',
        'wrongStamp',
        'investigation',
      ),
    );
    const idle = await addUser(t.deps, { tenantId, domain }, 'IdleSet', 'section_manager');
    const handled = await createRequest(t.deps, gc, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Set idle',
      description: 'Logged on a call.',
      attachmentIds: [],
      onBehalfOf: { email: `idle@${domain}`, name: 'Caller idle', channel: 'call' },
      acceptNow: { handlerId: idle.id },
    });
    expect(await listed(actorOf(tenantId, idle.id, 'section_manager'), { queue: 'open' })).toEqual([
      handled.id,
    ]);
  });

  // Guards in `findSectionScope`: the tenant permission first, then the section permission. The
  // membership row alone must not move a caller into the section set.
  it('does not narrow a caller with the tenant scope, nor one without oversight.section', async () => {
    const both = {
      ...manager,
      roles: ['gc', 'section_manager'] as Actor['roles'],
      permissions: permissionsOf(['gc', 'section_manager']),
    };
    expect(await listed(both, { queue: 'open' })).toEqual(await listed(gc, { queue: 'open' }));
    expect(await listed(both, { queue: 'open' })).toContain(ids.otherSection);
    const demoted = { ...manager, permissions: permissionsOf(['handler']) };
    expect(await listed(demoted, { queue: 'open' })).toEqual(idsOfKinds('noStamp', 'wrongStamp'));
  });

  // Guard: the `requests.tenant_id` filter of `sectionSetRequests` (section-set.ts). Sections are
  // keyed (tenant_id, id), so another tenant holds a section with the same ID and a request
  // stamped with it; the manager's own section ID alone would match it.
  it("leaves out another tenant's request stamped with a section of the same ID", async () => {
    const own = await t.deps.db
      .selectFrom('sections')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('name', '=', 'Set own')
      .executeTakeFirstOrThrow();
    const foreign = await plantRequestInSameSectionOfAnotherTenant(t.deps, own.id);

    for (const queue of ['open', 'closed'] as const) {
      expect(await listed(manager, { queue })).not.toContain(foreign);
    }
    expect(await listed(manager, { queue: 'open' })).toEqual(
      idsOfKinds('running', 'moved', 'court', 'asked'),
    );
  });
});

// Guard: the approval filter of `awaiting_my_approval` in list-requests.ts. The queue holds what the
// caller may approve now, which is less than what a section manager may see.
describe('listRequests awaiting_my_approval', () => {
  const queue = 'awaiting_my_approval';
  let s: ApprovalFixture;
  const ids: Record<string, string> = {};

  const listed = async (actor: Actor, query: Parameters<typeof listRequests>[2] = {}) =>
    (await listRequests(t.deps, actor, { queue, limit: 100, ...query })).items
      .map((item) => item.id)
      .sort();
  const idsOfKinds = (...kinds: string[]) => kinds.map((kind) => ids[kind] as string).sort();

  beforeAll(async () => {
    s = await makeApprovalFixture(t.deps);
    // Omar is in Mona's section, Ivan in Lina's, Hana and Zed in none.
    ids.review = await s.openAt('contract_review', 'approval', s.omar);
    ids.opinion = await s.openAt('legal_opinion', 'approval', s.omar);
    ids.otherSection = await s.openAt('contract_review', 'approval', s.ivan);
    ids.noSection = await s.openAt('contract_review', 'approval', s.hana);
    ids.handledByZed = await s.openAt('contract_review', 'approval', s.zed);
    ids.investigation = await s.openAt('investigation', 'approval', s.omar);
    ids.investigationOfMona = await s.openAt('investigation', 'approval', s.mona);
    ids.handledByMona = await s.openAt('contract_review', 'approval', s.mona);
    ids.filedByMona = await s.openAt('contract_review', 'approval', s.omar, s.mona);
    ids.handledByGc = await s.openAt('contract_review', 'approval', s.gc);
    ids.filedByGc = await s.openAt('contract_review', 'approval', s.hana, s.gc);
    ids.paused = await s.openAt('contract_review', 'approval', s.omar);
    await postMessage(t.deps, s.omar, ids.paused, {
      kind: 'question',
      body: 'Which annex applies?',
      attachmentIds: [],
      answersMessageId: null,
    });

    // Not waiting for approval: another stage, triage, rejected, and approved already.
    ids.negotiation = await s.openAt('contract_review', 'negotiation', s.omar);
    ids.triage = await submit(s.tenantId, s.sara.userId);
    ids.rejected = await submit(s.tenantId, s.sara.userId);
    await rejectRequest(t.deps, s.gc, ids.rejected, { reason: 'Out of scope.' });
    ids.approved = await s.openAt('contract_review', 'approval', s.omar);
    await approveRequest(t.deps, s.gc, ids.approved);

    // Another tenant's, in a section with the same ID as Mona's (sections are keyed by tenant too).
    const { section_id: commercial } = await s.requestRow(ids.review);
    ids.foreign = await plantRequestInSameSectionOfAnotherTenant(t.deps, commercial as string);
    await t.deps.db
      .updateTable('requests')
      .set({ stage_key: 'approval' })
      .where('id', '=', ids.foreign)
      .execute();
  });

  it('gives the GC every request in Approval in their tenant, and nothing else', async () => {
    expect(await listed(s.gc)).toEqual(
      idsOfKinds(
        'review',
        'opinion',
        'otherSection',
        'noSection',
        'handledByZed',
        'investigation',
        'investigationOfMona',
        'handledByMona',
        'filedByMona',
        'handledByGc',
        'filedByGc',
        'paused',
      ),
    );
  });

  it("gives a section manager their section's requests, without the ones they handle or filed", async () => {
    // Mona may read all three, so their absence is the approval rule and not visibility.
    for (const kind of ['investigationOfMona', 'handledByMona', 'filedByMona'])
      expect((await getRequestDetail(t.deps, s.mona, ids[kind] as string)).id).toBe(ids[kind]);

    expect(await listed(s.mona)).toEqual(idsOfKinds('review', 'opinion', 'paused'));
    expect(await listed(s.lina)).toEqual(idsOfKinds('otherSection'));
  });

  it('gives a section manager of no section an empty list, even with a request they handle', async () => {
    const handled = ids.handledByZed as string;
    expect((await getRequestDetail(t.deps, s.zed, handled)).id).toBe(handled);

    expect(await listRequests(t.deps, s.zed, { queue })).toEqual({ items: [], nextCursor: null });
  });

  it('lists a paused request in Approval, and not one paused at another stage', async () => {
    const local = await makeApprovalFixture(t.deps);
    const [paused] = [
      await local.openAt('contract_review', 'approval', local.omar),
      await local.openAt('contract_review', 'negotiation', local.omar),
    ];
    for (const { id } of (await listRequests(t.deps, local.gc, { queue: 'open' })).items)
      await postMessage(t.deps, local.omar, id, {
        kind: 'question',
        body: 'Which annex applies?',
        attachmentIds: [],
        answersMessageId: null,
      });

    for (const actor of [local.gc, local.mona]) {
      expect((await listRequests(t.deps, actor, { queue })).items).toMatchObject([
        {
          id: paused,
          clock: { pause: { kind: 'requester' } },
          openQuestion: { askedAt: '2026-11-08T07:00:00.000Z' },
        },
      ]);
    }
  });

  it('narrows by service type and by handler', async () => {
    expect(await listed(s.gc, { serviceType: 'investigation' })).toEqual(
      idsOfKinds('investigation', 'investigationOfMona'),
    );
    expect(await listed(s.gc, { handlerId: s.ivan.userId })).toEqual(idsOfKinds('otherSection'));
    expect(await listed(s.mona, { serviceType: 'legal_opinion' })).toEqual(idsOfKinds('opinion'));
    expect(await listed(s.mona, { handlerId: s.omar.userId })).toEqual(
      idsOfKinds('review', 'opinion', 'paused'),
    );
    expect(await listed(s.mona, { handlerId: s.ivan.userId })).toEqual([]);
  });

  it('holds exactly the requests whose detail offers approve, for the GC and every section manager', async () => {
    const all = await t.deps.db
      .selectFrom('requests')
      .select('id')
      .where('tenant_id', '=', s.tenantId)
      .execute();
    const offersApprove = async (actor: Actor, id: string) => {
      const detail = await getRequestDetail(t.deps, actor, id).catch((error: unknown) => {
        // A request the caller may not see has no detail, so it offers nothing.
        if ((error as { code?: string }).code === 'not_found') return null;
        throw error;
      });
      return detail?.allowedActions.includes('approve') ?? false;
    };

    // The counts are by hand, so two empty answers cannot agree by accident.
    for (const [name, actor, count] of [
      ['the GC', s.gc, 12],
      ['Mona', s.mona, 3],
      ['Lina', s.lina, 1],
      ['Zed', s.zed, 0],
      ['Nadia', s.nadia, 0],
    ] as const) {
      const approvable: string[] = [];
      for (const { id } of all) if (await offersApprove(actor, id)) approvable.push(id);
      expect(approvable, name).toHaveLength(count);
      expect(await listed(actor), name).toEqual(approvable.sort());
    }
  });

  it('goes by the section stored on the request, not by where its handler is now', async () => {
    const local = await makeApprovalFixture(t.deps);
    const stamped = await local.openAt('contract_review', 'approval', local.omar);
    const { section_id: disputes } = await local.requestRow(
      await local.openAt('contract_review', 'negotiation', local.ivan),
    );
    await t.deps.db
      .updateTable('section_members')
      .set({ section_id: disputes as string })
      .where('tenant_id', '=', local.tenantId)
      .where('user_id', '=', local.omar.userId)
      .execute();

    expect(await listed(local.mona)).toEqual([stamped]);
    expect(await listed(local.lina)).toEqual([]);
  });

  it('follows the section to its new manager', async () => {
    const local = await makeApprovalFixture(t.deps);
    const id = await local.openAt('contract_review', 'approval', local.omar);
    await local.openAt('contract_review', 'negotiation', local.omar);
    expect(await listed(local.mona)).toEqual([id]);
    expect(await listed(local.nadia)).toEqual([]);

    await local.replaceCommercialManager();

    expect(await listed(local.nadia)).toEqual([id]);
    expect(await listed(local.mona)).toEqual([]);
  });

  it('lists the newest submission first and pages one by one with no repeat and no skip', async () => {
    let at = DEMO_INSTANT;
    const local = await makeApprovalFixture({ ...t.deps, now: () => at });
    const submittedAgo = (minutes: number, stageKey = 'approval') => {
      at = new Date(DEMO_INSTANT.getTime() - minutes * MINUTE);
      return local.openAt('contract_review', stageKey, local.omar);
    };
    // Made out of order, since IDs grow with creation; two share an instant, and requests at
    // another stage sit between them, which must not leave a short or an empty page.
    const middle = await submittedAgo(20);
    const newest = await submittedAgo(10);
    const oldest = await submittedAgo(40);
    const tied = [await submittedAgo(30), await submittedAgo(30)];
    await submittedAgo(5, 'negotiation');
    await submittedAgo(25, 'negotiation');
    await submittedAgo(50, 'negotiation');
    const [tiedLow, tiedHigh] = tied.sort() as [string, string];

    for (const actor of [local.gc, local.mona]) {
      expect(await allPages(actor, { queue, limit: 1 })).toEqual([
        [newest],
        [middle],
        [tiedHigh],
        [tiedLow],
        [oldest],
      ]);
    }
  });
});
