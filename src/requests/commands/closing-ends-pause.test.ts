import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { insertMessage, insertRequesterPause } from '../queries.ts';
import { getRequestDetail } from '../request-detail.ts';
import { acceptRequest } from './accept-request.ts';
import { approveRequest } from './approve-request.ts';
import { closeRequest } from './close-request.ts';
import { createRequest } from './create-request.ts';
import { editRequestInTriage } from './edit-request-in-triage.ts';
import { postMessage } from './post-message.ts';
import { withdrawRequest } from './withdraw-request.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let gc: Actor;
let handler: Actor;
let sara: Actor;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

const ASKED_AT = new Date('2026-11-08T07:00:00Z');
const CLOSED_AT = new Date('2026-11-09T09:30:00Z');

beforeAll(async () => {
  acme = await makeTenant(t.deps);
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
  handler = actorOf(acme.tenantId, acme.handlerOne.id, ['handler']);
  const saraRow = await addRequester(t.deps, acme, 'Sara');
  sara = actorOf(acme.tenantId, saraRow.id, ['requester']);
});

/** A contract_review at Approval, the one stage where all three closing commands can run. */
async function atApproval() {
  const { id } = await createRequest(t.deps, sara, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Vendor contract',
    description: 'Please review the vendor contract before signing.',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  });
  await editRequestInTriage(t.deps, gc, id, {
    serviceType: 'contract_review',
    priority: 'normal',
    urgentReason: null,
    subject: 'Vendor contract',
    description: 'Please review the vendor contract before signing.',
  });
  await acceptRequest(t.deps, gc, id, { handlerId: handler.userId });
  await t.deps.db
    .updateTable('requests')
    .set({ stage_key: 'approval' })
    .where('tenant_id', '=', acme.tenantId)
    .where('id', '=', id)
    .execute();
  return id;
}

const askedAt = { now: fixedNow(ASKED_AT) };

async function pauseByQuestion(id: string) {
  await postMessage({ ...t.deps, ...askedAt }, handler, id, {
    kind: 'question',
    body: 'Which entity signed the offer?',
    attachmentIds: [],
    answersMessageId: null,
  });
}

function pauseByCourt(id: string) {
  return t.deps.db
    .insertInto('clock_pauses')
    .values({
      tenant_id: acme.tenantId,
      request_id: id,
      kind: 'court',
      started_at: ASKED_AT,
      ended_at: null,
      next_hearing_date: '2026-12-01',
      question_message_id: null,
    })
    .execute();
}

const pausesOf = (id: string) =>
  t.deps.db
    .selectFrom('clock_pauses')
    .select(['kind', 'started_at', 'ended_at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .execute();

const closingDeps = () => ({ ...t.deps, now: fixedNow(CLOSED_AT) });

const commands = {
  close: (id: string) => closeRequest(closingDeps(), handler, id, { outcome: 'withdrawn' }),
  withdraw: (id: string) => withdrawRequest(closingDeps(), sara, id),
  approve: (id: string) => approveRequest(closingDeps(), gc, id),
} as const;

const pauses = { question: pauseByQuestion, court: pauseByCourt } as const;

describe('closing a request ends its open pause', () => {
  for (const [command, run] of Object.entries(commands)) {
    for (const [kind, pause] of Object.entries(pauses)) {
      it(`${command} on a request paused by ${kind === 'question' ? 'a question' : 'a court wait'} leaves no open pause, and the detail shows no clock or open question`, async () => {
        const id = await atApproval();
        await pause(id);
        expect(await pausesOf(id)).toHaveLength(1);
        // The requester's own clock is always null, so the clock is read as the handler.
        expect((await getRequestDetail(t.deps, handler, id)).clock).not.toBeNull();

        await run(id);

        const rows = await pausesOf(id);
        expect(rows).toHaveLength(1);
        expect(rows.every((row) => row.ended_at !== null)).toBe(true);
        const detail = await getRequestDetail(t.deps, handler, id);
        expect(detail.clock).toBeNull();
        expect(detail.openQuestion).toBeNull();
      });
    }
  }

  it('stamps the ended pause with the same instant as the close audit event', async () => {
    const id = await atApproval();
    await pauseByQuestion(id);

    await commands.close(id);

    const [pause] = await pausesOf(id);
    const event = await t.deps.db
      .selectFrom('audit_events')
      .select('at')
      .where('tenant_id', '=', acme.tenantId)
      .where('target_id', '=', id)
      .where('action', '=', 'request.closed')
      .executeTakeFirstOrThrow();
    expect(event.at).toEqual(CLOSED_AT);
    expect(pause?.ended_at).toEqual(event.at);
    expect(pause?.started_at).toEqual(ASKED_AT);
  });

  for (const [command, run] of Object.entries(commands)) {
    it(`${command} that waits behind a question holding the request lock still ends that question's pause`, async () => {
      const id = await atApproval();

      // The question has the request lock and its pause inserted but not committed, so the close
      // cannot see the pause until the question commits. The close must end the pause only after
      // that: the row lock and the request update both queue it behind the question, and ending
      // the pause before either would miss it and leave an open pause on a closed request.
      const question = await heldOpen(t.deps.db, async (tx) => {
        await tx
          .selectFrom('requests')
          .select('id')
          .where('tenant_id', '=', acme.tenantId)
          .where('id', '=', id)
          .forUpdate()
          .execute();
        const questionMessageId = await insertMessage(tx, {
          tenantId: acme.tenantId,
          requestId: id,
          authorId: handler.userId,
          kind: 'question',
          body: 'Which entity signed the offer?',
          createdAt: ASKED_AT,
        });
        await insertRequesterPause(tx, {
          tenantId: acme.tenantId,
          requestId: id,
          questionMessageId,
          startedAt: ASKED_AT,
        });
      });
      const closing = run(id);
      await waitForLockWaiters(t.deps.db, 1);
      question.release();
      await question.done;
      await closing;

      const rows = await pausesOf(id);
      expect(rows).toHaveLength(1);
      expect(rows.filter((row) => row.ended_at === null)).toEqual([]);
      expect(rows[0]?.ended_at).toEqual(CLOSED_AT);
    });
  }
});
