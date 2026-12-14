import { beforeEach, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import {
  type ApprovalFixture,
  makeApprovalFixture,
} from '../../../test/support/section-approval.ts';
import { addUser } from '../../../test/support/tenant.ts';
import { deleteSection } from '../../legal-team/commands/delete-section.ts';
import { updateSection } from '../../legal-team/commands/update-section.ts';
import { removeRole } from '../../users/commands/remove-role.ts';
import { reassignRequest } from './reassign-request.ts';

/**
 * Q5 (b): when the approver of a request waiting in Approval changes, the new approver gets one
 * `approval_requested` per request, in-app and by email, in the change's own transaction. One
 * block per caller. Requests are put straight into Approval, so any notice found here was sent
 * by the change under test and not by a move.
 */
const t = useTestDeps();
let f: ApprovalFixture;

beforeEach(async () => {
  f = await makeApprovalFixture(t.deps);
});

async function told(requestIds: string[]) {
  const notices = await t.deps.db
    .selectFrom('notifications')
    .select(['user_id', 'request_id'])
    .where('tenant_id', '=', f.tenantId)
    .where('kind', '=', 'approval_requested')
    .where('request_id', 'in', requestIds)
    .execute();
  const emails = await t.deps.db
    .selectFrom('outbox_emails')
    .select(['user_id', 'request_id', 'link_path'])
    .where('tenant_id', '=', f.tenantId)
    .where('template', '=', 'approval_requested')
    .where('request_id', 'in', requestIds)
    .execute();
  const key = (r: { user_id: string; request_id: string | null }) => `${r.user_id}:${r.request_id}`;
  return { notices: notices.map(key).sort(), emails: emails.map(key).sort(), emailRows: emails };
}

const expectTold = async (requestIds: string[], userId: string, about: string[]) => {
  const want = about.map((id) => `${userId}:${id}`).sort();
  const got = await told(requestIds);
  expect(got.notices).toEqual(want);
  expect(got.emails).toEqual(want);
  for (const row of got.emailRows) expect(row.link_path).toBe(`/requests/${row.request_id}`);
};

async function twoInApprovalOneNot() {
  const one = await f.openAt('contract_review', 'approval', f.omar);
  const two = await f.openAt('contract_review', 'approval', f.omar);
  const outside = await f.openAt('contract_review', 'negotiation', f.omar);
  return { one, two, outside, all: [one, two, outside] };
}

describe('updateSection tells the new approver', () => {
  const sectionId = async () =>
    (
      await t.deps.db
        .selectFrom('sections')
        .select('id')
        .where('tenant_id', '=', f.tenantId)
        .where('name', '=', 'Commercial')
        .executeTakeFirstOrThrow()
    ).id;

  it('tells a replacement manager once per request in Approval, and the old one nothing', async () => {
    const r = await twoInApprovalOneNot();

    await updateSection(t.deps, f.admin, await sectionId(), {
      name: 'Commercial',
      managerId: f.nadia.userId,
      handlerIds: [f.omar.userId],
    });

    await expectTold(r.all, f.nadia.userId, [r.one, r.two]);
  });

  it('moves the approver from the GC to the manager named for a managerless section', async () => {
    await t.deps.db
      .deleteFrom('section_members')
      .where('tenant_id', '=', f.tenantId)
      .where('user_id', '=', f.mona.userId)
      .execute();
    const r = await twoInApprovalOneNot();

    await updateSection(t.deps, f.admin, await sectionId(), {
      name: 'Commercial',
      managerId: f.mona.userId,
      handlerIds: [f.omar.userId],
    });

    await expectTold(r.all, f.mona.userId, [r.one, r.two]);
  });

  it('tells nobody when the manager stays, whatever else changes', async () => {
    const r = await twoInApprovalOneNot();

    await updateSection(t.deps, f.admin, await sectionId(), {
      name: 'Commercial team',
      managerId: f.mona.userId,
      handlerIds: [f.omar.userId],
    });

    expect(await told(r.all)).toMatchObject({ notices: [], emails: [] });
  });
});

describe('deleteSection tells the GC', () => {
  const commercial = () =>
    t.deps.db
      .selectFrom('sections')
      .select('id')
      .where('tenant_id', '=', f.tenantId)
      .where('name', '=', 'Commercial')
      .executeTakeFirstOrThrow();

  it('tells the GC once per request that waited for the manager, when someone else deletes', async () => {
    const r = await twoInApprovalOneNot();

    await deleteSection(t.deps, f.admin, (await commercial()).id);

    await expectTold(r.all, f.gc.userId, [r.one, r.two]);
  });

  it('gives the GC no notice of their own deletion', async () => {
    const r = await twoInApprovalOneNot();

    await deleteSection(t.deps, f.gc, (await commercial()).id);

    expect(await told(r.all)).toMatchObject({ notices: [], emails: [] });
  });
});

describe('removeRole tells the GC when a manager is removed', () => {
  it('tells the GC once per request waiting for that manager, and the manager nothing', async () => {
    const r = await twoInApprovalOneNot();

    await removeRole(t.deps, f.admin, f.mona.userId, 'section_manager');

    await expectTold(r.all, f.gc.userId, [r.one, r.two]);
  });

  it('sends nothing for the requests not waiting for that manager', async () => {
    // Mona filed this one, so the GC approved it all along; her removal changes nothing for it.
    const hers = await f.openAt('contract_review', 'approval', f.omar, f.mona);
    const theirs = await f.openAt('contract_review', 'approval', f.omar);

    await removeRole(t.deps, f.admin, f.mona.userId, 'section_manager');

    await expectTold([hers, theirs], f.gc.userId, [theirs]);
  });
});

describe('removeRole hands the work of a handler to the GC and tells them', () => {
  it('tells the GC once about the request in Approval of a member who loses handler, and the manager nothing', async () => {
    const waiting = await f.openAt('contract_review', 'approval', f.omar);
    const working = await f.openAt('contract_review', 'negotiation', f.omar);

    await removeRole(t.deps, f.admin, f.omar.userId, 'handler');

    await expectTold([waiting, working], f.gc.userId, [waiting]);
  });

  it('tells nobody when the GC removes the role themselves, as the GC is the actor', async () => {
    const waiting = await f.openAt('contract_review', 'approval', f.omar);

    await removeRole(t.deps, f.gc, f.omar.userId, 'handler');

    expect(await told([waiting])).toMatchObject({ notices: [], emails: [] });
  });
});

describe('reassignRequest tells the new approver', () => {
  it('tells the other section manager once per request in Approval, and the old one nothing', async () => {
    const r = await twoInApprovalOneNot();

    for (const id of r.all) await reassignRequest(t.deps, f.gc, id, { handlerId: f.ivan.userId });

    await expectTold(r.all, f.lina.userId, [r.one, r.two]);
  });

  it('tells nobody when the new handler is in the same section', async () => {
    const yara = await addUser(t.deps, f, 'Yara', 'handler');
    await t.deps.db
      .insertInto('section_members')
      .values({
        tenant_id: f.tenantId,
        user_id: yara.id,
        is_manager: false,
        section_id: (
          await t.deps.db
            .selectFrom('section_members')
            .select('section_id')
            .where('tenant_id', '=', f.tenantId)
            .where('user_id', '=', f.omar.userId)
            .executeTakeFirstOrThrow()
        ).section_id,
      })
      .execute();
    const id = await f.openAt('contract_review', 'approval', f.omar);

    await reassignRequest(t.deps, f.gc, id, { handlerId: yara.id });

    expect(await told([id])).toMatchObject({ notices: [], emails: [] });
  });
});
