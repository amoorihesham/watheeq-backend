import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { seedSection } from '../../test/support/sections.ts';
import { addRequester, addUser, makeTenantWithoutSection } from '../../test/support/tenant.ts';
import { downloadAttachment } from '../attachments/commands/download-attachment.ts';
import { insertAttachment } from '../attachments/queries.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { Refusal } from '../core/refusal.ts';
import { acceptRequest } from './commands/accept-request.ts';
import { createRequest } from './commands/create-request.ts';
import { editRequestInTriage } from './commands/edit-request-in-triage.ts';
import { moveRequestStage } from './commands/move-request-stage.ts';
import { postMessage } from './commands/post-message.ts';
import { startCourtWait } from './commands/start-court-wait.ts';
import { getRequestHistory } from './history.ts';
import { listMessages } from './messages.ts';
import { getRequestDetail } from './request-detail.ts';

/**
 * Q2 (a) end to end: a section manager on a request stamped with their section reads the thread,
 * the internal notes, the history, and the attachments, posts internal notes, and does nothing
 * else. The stamp comes from a real accept, not from a hand-written row.
 */
const t = useTestDeps();

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

type Fixture = Awaited<ReturnType<typeof setup>>;
let f: Fixture;

async function setup() {
  const tenant = await makeTenantWithoutSection(t.deps);
  const gc = actorOf(tenant.tenantId, tenant.gc.id, ['gc']);
  const sara = actorOf(tenant.tenantId, (await addRequester(t.deps, tenant, 'Sara')).id, [
    'requester',
  ]);
  const monaRow = await addUser(t.deps, tenant, 'Mona', 'section_manager');
  const mona = actorOf(tenant.tenantId, monaRow.id, ['section_manager']);
  const linaRow = await addUser(t.deps, tenant, 'Lina', 'section_manager');
  const lina = actorOf(tenant.tenantId, linaRow.id, ['section_manager']);
  const omar = actorOf(tenant.tenantId, tenant.handlerOne.id, ['handler']);
  const hana = actorOf(tenant.tenantId, tenant.handlerTwo.id, ['handler']);
  await seedSection(t.deps, tenant.tenantId, 'Commercial', {
    managerId: mona.userId,
    handlerIds: [omar.userId],
  });
  await seedSection(t.deps, tenant.tenantId, 'Disputes', {
    managerId: lina.userId,
    handlerIds: [hana.userId],
  });

  const submit = (requester: Actor, serviceType: 'legal_opinion' | 'litigation_case') =>
    createRequest(t.deps, requester, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Supply agreement',
      description: 'Please review the supply agreement.',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    }).then(async ({ id }) => {
      if (serviceType !== 'legal_opinion')
        await editRequestInTriage(t.deps, gc, id, {
          serviceType,
          priority: 'normal',
          urgentReason: null,
          subject: 'Supply agreement',
          description: 'Please review the supply agreement.',
        });
      return id;
    });
  const accepted = async (
    requester: Actor,
    serviceType: 'legal_opinion' | 'litigation_case',
    handler: Actor,
  ) => {
    const id = await submit(requester, serviceType);
    await acceptRequest(t.deps, gc, id, { handlerId: handler.userId });
    return id;
  };

  // Omar's request, stamped Commercial; Mona's own request, handled by Omar; Hana's, stamped Disputes.
  const theirs = await accepted(sara, 'legal_opinion', omar);
  const court = await accepted(sara, 'litigation_case', omar);
  const own = await accepted(mona, 'legal_opinion', omar);
  const other = await accepted(sara, 'legal_opinion', hana);

  const note = (actor: Actor, id: string, body: string, attachmentIds: string[] = []) =>
    postMessage(t.deps, actor, id, {
      kind: 'internal_note',
      body,
      attachmentIds,
      answersMessageId: null,
    });
  const noteFile = await insertAttachment(t.deps.db, {
    tenantId: tenant.tenantId,
    uploadedBy: omar.userId,
    filename: 'draft.pdf',
    contentType: 'application/pdf',
    sizeBytes: 10,
    storageKey: randomUUID(),
    uploadedAt: DEMO_INSTANT,
  });
  await note(omar, theirs, 'Counterparty wants 30 days.', [noteFile.id]);
  await note(omar, own, 'A note on Mona’s own request.');
  await note(hana, other, 'Disputes only.');
  await postMessage(t.deps, omar, theirs, {
    kind: 'thread',
    body: 'Reviewing.',
    attachmentIds: [],
    answersMessageId: null,
  });
  return {
    tenant,
    gc,
    sara,
    mona,
    lina,
    omar,
    hana,
    theirs,
    court,
    own,
    other,
    noteFile: noteFile.id,
    note,
  };
}

beforeAll(async () => {
  f = await setup();
});

const refusal = (p: Promise<unknown>) => p.catch((e) => e);

describe('a section manager on a request stamped with their section', () => {
  it('reads the thread and the internal notes, and sees the history and the allowed actions', async () => {
    const page = await listMessages(t.deps, f.mona, f.theirs, {});
    expect(page.items.map((m) => m.body)).toEqual(['Counterparty wants 30 days.', 'Reviewing.']);

    const history = await getRequestHistory(t.deps, f.mona, f.theirs, {});
    expect(history.items.length).toBeGreaterThan(0);

    const detail = await getRequestDetail(t.deps, f.mona, f.theirs);
    expect(detail.allowedActions).toEqual(['post_internal_note']);
  });

  it('gets a download link for the file of an internal note', async () => {
    const link = await downloadAttachment(t.deps, f.mona, f.noteFile);
    expect(link.url).toMatch(/^https?:/);
  });

  it('posts an internal note, written as theirs', async () => {
    await f.note(f.mona, f.theirs, 'Approve once the term is 30 days.');
    const page = await listMessages(t.deps, f.mona, f.theirs, {});
    expect(page.items.at(-1)).toMatchObject({
      kind: 'internal_note',
      body: 'Approve once the term is 30 days.',
      author: { id: f.mona.userId },
    });
  });

  it('is refused a thread message, a stage move, and a court wait with 403, leaving nothing', async () => {
    const count = () =>
      t.deps.db
        .selectFrom('messages')
        .select(({ fn }) => fn.countAll<string>().as('n'))
        .where('tenant_id', '=', f.tenant.tenantId)
        .where('request_id', '=', f.theirs)
        .executeTakeFirstOrThrow()
        .then((r) => Number(r.n));
    const before = await count();
    const events = () =>
      t.deps.db
        .selectFrom('audit_events')
        .select(({ fn }) => fn.countAll<string>().as('n'))
        .where('tenant_id', '=', f.tenant.tenantId)
        .executeTakeFirstOrThrow()
        .then((r) => Number(r.n));
    const eventsBefore = await events();

    const post = (kind: 'thread' | 'question') =>
      refusal(
        postMessage(t.deps, f.mona, f.theirs, {
          kind,
          body: 'Hello',
          attachmentIds: [],
          answersMessageId: null,
        }),
      );
    for (const r of [
      await post('thread'),
      await post('question'),
      await refusal(moveRequestStage(t.deps, f.mona, f.theirs, { toStageKey: 'review' })),
      await refusal(startCourtWait(t.deps, f.mona, f.court, { nextHearingDate: '2027-01-10' })),
    ]) {
      expect(r).toBeInstanceOf(Refusal);
      expect(r).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    }
    expect(await count()).toBe(before);
    expect(await events()).toBe(eventsBefore);
  });
});

describe('a section manager on a request they filed in their own section', () => {
  it('reads it as its requester: no internal notes, no history, no note', async () => {
    const page = await listMessages(t.deps, f.mona, f.own, {});
    expect(page.items).toEqual([]);

    expect(await refusal(getRequestHistory(t.deps, f.mona, f.own, {}))).toMatchObject({
      kind: 'forbidden',
    });
    expect(await refusal(f.note(f.mona, f.own, 'My own note'))).toMatchObject({
      kind: 'forbidden',
    });
    const detail = await getRequestDetail(t.deps, f.mona, f.own);
    expect(detail.allowedActions).toEqual(['withdraw', 'post_message']);
  });
});

describe('a section manager on another section request', () => {
  it('gets 404 on every read and write, and no note is written', async () => {
    const calls = [
      listMessages(t.deps, f.mona, f.other, {}),
      getRequestHistory(t.deps, f.mona, f.other, {}),
      getRequestDetail(t.deps, f.mona, f.other),
      f.note(f.mona, f.other, 'Not mine'),
    ];
    for (const r of await Promise.all(calls.map(refusal)))
      expect(r).toMatchObject({ kind: 'not_found' });
    const notes = await t.deps.db
      .selectFrom('messages')
      .select('body')
      .where('tenant_id', '=', f.tenant.tenantId)
      .where('request_id', '=', f.other)
      .execute();
    expect(notes.map((m) => m.body)).toEqual(['Disputes only.']);
  });
});
