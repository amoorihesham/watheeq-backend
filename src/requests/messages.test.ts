import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { addRequester, makeTenant } from '../../test/support/tenant.ts';
import { insertAttachment } from '../attachments/queries.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { Refusal } from '../core/refusal.ts';
import { fixedNow } from '../platform/time/now.ts';
import { acceptRequest } from './commands/accept-request.ts';
import { createRequest } from './commands/create-request.ts';
import { postMessage } from './commands/post-message.ts';
import { getMessage, listMessages } from './messages.ts';

const t = useTestDeps();

let acme: Awaited<ReturnType<typeof makeTenant>>;
let gc: Actor;
let handler: Actor;
let outgoingGc: Actor;
let sara: Actor;
let requestId: string;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

/** Each post gets its own second, so "oldest first" is a statement about time and not about luck. */
let tick = 0;
const post = (
  actor: Actor,
  kind: 'thread' | 'internal_note',
  body: string,
  attachmentIds: string[] = [],
) =>
  postMessage(
    { ...t.deps, now: fixedNow(new Date(DEMO_INSTANT.getTime() + ++tick * 1000)) },
    actor,
    requestId,
    { kind, body, attachmentIds, answersMessageId: null },
  );

let fileId: string;
let threadOne: string;

beforeAll(async () => {
  acme = await makeTenant(t.deps);
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
  handler = actorOf(acme.tenantId, acme.handlerOne.id, ['handler']);
  const saraRow = await addRequester(t.deps, acme, 'Sara');
  sara = actorOf(acme.tenantId, saraRow.id, ['requester']);
  // Only the actor's permissions matter to the code under test, so a plain user row stands in.
  const omar = await addRequester(t.deps, acme, 'Omar');
  outgoingGc = actorOf(acme.tenantId, omar.id, ['outgoing_gc']);

  requestId = await createRequest(t.deps, sara, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Overtime policy for Ramadan',
    description: 'Does the new overtime policy comply with the labour law?',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  }).then(({ id }) => id);
  await acceptRequest(t.deps, gc, requestId, { handlerId: handler.userId });

  const file = await insertAttachment(t.deps.db, {
    tenantId: acme.tenantId,
    uploadedBy: sara.userId,
    filename: 'offer.pdf',
    contentType: 'application/pdf',
    sizeBytes: 1024,
    storageKey: randomUUID(),
    uploadedAt: DEMO_INSTANT,
  });
  fileId = file.id;
  threadOne = await post(sara, 'thread', 'Offer attached.', [fileId]);
  await post(handler, 'internal_note', 'Counterparty wants 30 days.');
  await post(handler, 'thread', 'Received, reviewing.');
  await post(gc, 'internal_note', 'Escalate if no reply.');
  await post(sara, 'thread', 'Thank you.');
});

const bodies = (page: { items: { body: string | null }[] }) => page.items.map((m) => m.body);

describe('listMessages', () => {
  it('gives the requester the thread and no internal note, oldest first, with files and a null sendBack', async () => {
    const page = await listMessages(t.deps, sara, requestId, {});

    expect(bodies(page)).toEqual(['Offer attached.', 'Received, reviewing.', 'Thank you.']);
    expect(page.items.every((m) => m.kind === 'thread' && m.sendBack === null)).toBe(true);
    expect(page.items[0]?.attachments).toEqual([
      {
        id: fileId,
        filename: 'offer.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1024,
        uploadedAt: DEMO_INSTANT.toISOString(),
      },
    ]);
    expect(page.items[0]?.author).toMatchObject({ id: sara.userId, erased: false });
    expect(page.nextCursor).toBeNull();
  });

  it('gives the handler, the GC, and the outgoing GC both kinds', async () => {
    for (const actor of [handler, gc, outgoingGc]) {
      const page = await listMessages(t.deps, actor, requestId, {});
      expect(bodies(page)).toEqual([
        'Offer attached.',
        'Counterparty wants 30 days.',
        'Received, reviewing.',
        'Escalate if no reply.',
        'Thank you.',
      ]);
      expect(page.items.map((m) => m.sendBack)).toEqual([null, null, null, null, null]);
    }
  });

  it('pages across two pages with the shared cursor, and a requester page is full of visible messages', async () => {
    const first = await listMessages(t.deps, sara, requestId, { limit: 2 });
    expect(bodies(first)).toEqual(['Offer attached.', 'Received, reviewing.']);
    expect(first.nextCursor).not.toBeNull();

    const second = await listMessages(t.deps, sara, requestId, {
      limit: 2,
      cursor: first.nextCursor as string,
    });
    expect(bodies(second)).toEqual(['Thank you.']);
    expect(second.nextCursor).toBeNull();

    const legalFirst = await listMessages(t.deps, handler, requestId, { limit: 3 });
    const legalSecond = await listMessages(t.deps, handler, requestId, {
      limit: 3,
      cursor: legalFirst.nextCursor as string,
    });
    expect([...bodies(legalFirst), ...bodies(legalSecond)]).toHaveLength(5);
  });

  it('refuses a malformed cursor with 422 invalid_value', async () => {
    const refusal = await listMessages(t.deps, sara, requestId, { cursor: 'nonsense' }).catch(
      (e) => e,
    );
    expect(refusal).toBeInstanceOf(Refusal);
    expect((refusal as Refusal).errors).toEqual([{ field: 'cursor', code: 'invalid_value' }]);
  });

  it("answers 404 to another tenant's caller and to a handler who cannot see the request", async () => {
    const other = await makeTenant(t.deps);
    const stranger = actorOf(other.tenantId, other.gc.id, ['gc']);
    await expect(listMessages(t.deps, stranger, requestId, {})).rejects.toMatchObject({
      code: 'not_found',
    });
    const unassigned = actorOf(acme.tenantId, acme.handlerTwo.id, ['handler']);
    await expect(listMessages(t.deps, unassigned, requestId, {})).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('getMessage', () => {
  it('shapes one posted message like a list item', async () => {
    const message = await getMessage(t.deps, sara, requestId, threadOne);
    expect(message).toMatchObject({ id: threadOne, kind: 'thread', sendBack: null });
    expect(message.attachments).toHaveLength(1);
  });
});
