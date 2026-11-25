import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { allocateReference, insertRequest } from './queries.ts';

const t = useTestDeps();
const CHECK = { code: '23514' };
const FOREIGN_KEY = { code: '23503' };

type Kind = 'thread' | 'internal_note' | 'question' | 'answer';
type MessageOverrides = {
  kind?: Kind;
  body?: string | null;
  answers_message_id?: string | null;
  send_back_from_stage_key?: string | null;
  send_back_to_stage_key?: string | null;
};

async function setup() {
  const db = t.deps.db;
  const acme = await makeTenant(t.deps);
  const request = async (tenant: { tenantId: string; gc: { id: string } }) =>
    insertRequest(db, {
      tenantId: tenant.tenantId,
      reference: await allocateReference(db, tenant.tenantId, DEMO_INSTANT),
      requesterId: tenant.gc.id,
      loggedBy: null,
      channel: null,
      state: 'waiting_triage',
      serviceType: 'legal_opinion',
      definitionVersion: 1,
      stageKey: 'new',
      noticeMinutes: 240,
      priority: 'normal',
      urgentReason: null,
      subject: 'Subject',
      description: 'Description',
      submittedAt: DEMO_INSTANT,
    });
  const message = (
    tenantId: string,
    requestId: string,
    authorId: string,
    overrides: MessageOverrides = {},
  ) =>
    db
      .insertInto('messages')
      .values({
        tenant_id: tenantId,
        request_id: requestId,
        author_id: authorId,
        kind: 'thread',
        body: 'Hello',
        answers_message_id: null,
        send_back_from_stage_key: null,
        send_back_to_stage_key: null,
        created_at: DEMO_INSTANT,
        ...overrides,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
  const file = (tenantId: string, uploadedBy: string, key: string) =>
    db
      .insertInto('attachments')
      .values({
        tenant_id: tenantId,
        uploaded_by: uploadedBy,
        filename: 'a.pdf',
        content_type: 'application/pdf',
        size_bytes: 10,
        storage_key: key,
        uploaded_at: DEMO_INSTANT,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
  const link = (
    tenantId: string,
    id: string,
    values: { request_id?: string | null; message_id?: string | null },
  ) =>
    db
      .updateTable('attachments')
      .set(values)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
  const own = await request(acme);
  return { acme, own, request, message, file, link };
}

describe('messages table', () => {
  it('accepts each kind in its valid shape', async () => {
    const { acme, own, message } = await setup();
    const at = (overrides: MessageOverrides) =>
      message(acme.tenantId, own.id, acme.gc.id, overrides);
    const question = await at({ kind: 'question' });
    await expect(at({ kind: 'thread' })).resolves.toBeDefined();
    await expect(at({ kind: 'internal_note' })).resolves.toBeDefined();
    await expect(at({ kind: 'answer', answers_message_id: question.id })).resolves.toBeDefined();
    await expect(
      at({
        kind: 'internal_note',
        send_back_from_stage_key: 'approval',
        send_back_to_stage_key: 'negotiation',
      }),
    ).resolves.toBeDefined();
    await expect(at({ body: null })).resolves.toBeDefined();
  });

  it('refuses an empty, blank, or over-long body and accepts exactly 10000 characters', async () => {
    const { acme, own, message } = await setup();
    const at = (body: string) => message(acme.tenantId, own.id, acme.gc.id, { body });
    await expect(at('')).rejects.toMatchObject(CHECK);
    await expect(at('   \n ')).rejects.toMatchObject(CHECK);
    await expect(at('x'.repeat(10001))).rejects.toMatchObject(CHECK);
    await expect(at('x'.repeat(10000))).resolves.toBeDefined();
  });

  it('allows answers_message_id only on an answer, and an answer must have one', async () => {
    const { acme, own, message } = await setup();
    const at = (overrides: MessageOverrides) =>
      message(acme.tenantId, own.id, acme.gc.id, overrides);
    const question = await at({ kind: 'question' });
    await expect(at({ kind: 'thread', answers_message_id: question.id })).rejects.toMatchObject(
      CHECK,
    );
    await expect(
      at({ kind: 'internal_note', answers_message_id: question.id }),
    ).rejects.toMatchObject(CHECK);
    await expect(at({ kind: 'question', answers_message_id: question.id })).rejects.toMatchObject(
      CHECK,
    );
    await expect(at({ kind: 'answer', answers_message_id: null })).rejects.toMatchObject(CHECK);
  });

  it('keeps the send-back pair both set or both null, and only on an internal note', async () => {
    const { acme, own, message } = await setup();
    const at = (overrides: MessageOverrides) =>
      message(acme.tenantId, own.id, acme.gc.id, overrides);
    await expect(
      at({ kind: 'internal_note', send_back_from_stage_key: 'approval' }),
    ).rejects.toMatchObject(CHECK);
    await expect(
      at({ kind: 'internal_note', send_back_to_stage_key: 'negotiation' }),
    ).rejects.toMatchObject(CHECK);
    for (const kind of ['thread', 'question'] as const) {
      await expect(
        at({ kind, send_back_from_stage_key: 'approval', send_back_to_stage_key: 'negotiation' }),
      ).rejects.toMatchObject(CHECK);
    }
  });

  it('refuses a message on, by, or answering across another tenant or request', async () => {
    const { acme, own, request, message } = await setup();
    const globex = await makeTenant(t.deps);
    const globexRequest = await request(globex);
    await expect(message(acme.tenantId, globexRequest.id, acme.gc.id)).rejects.toMatchObject(
      FOREIGN_KEY,
    );
    await expect(message(acme.tenantId, own.id, globex.gc.id)).rejects.toMatchObject(FOREIGN_KEY);

    const foreignQuestion = await message(globex.tenantId, globexRequest.id, globex.gc.id, {
      kind: 'question',
    });
    await expect(
      message(acme.tenantId, own.id, acme.gc.id, {
        kind: 'answer',
        answers_message_id: foreignQuestion.id,
      }),
    ).rejects.toMatchObject(FOREIGN_KEY);

    const other = await request(acme);
    const otherQuestion = await message(acme.tenantId, other.id, acme.gc.id, { kind: 'question' });
    await expect(
      message(acme.tenantId, own.id, acme.gc.id, {
        kind: 'answer',
        answers_message_id: otherQuestion.id,
      }),
    ).rejects.toMatchObject(FOREIGN_KEY);
  });
});

describe('message files', () => {
  it('links a file to a message of its own request', async () => {
    const { acme, own, message, file, link } = await setup();
    const sent = await message(acme.tenantId, own.id, acme.gc.id);
    const upload = await file(acme.tenantId, acme.gc.id, 'msg-file-ok');
    await expect(
      link(acme.tenantId, upload.id, { request_id: own.id, message_id: sent.id }),
    ).resolves.toBeDefined();
  });

  it('refuses a message file with no request', async () => {
    const { acme, own, message, file, link } = await setup();
    const sent = await message(acme.tenantId, own.id, acme.gc.id);
    const upload = await file(acme.tenantId, acme.gc.id, 'msg-file-no-request');
    await expect(link(acme.tenantId, upload.id, { message_id: sent.id })).rejects.toMatchObject(
      CHECK,
    );
  });

  it('refuses a message file whose request differs from its message request', async () => {
    const { acme, own, request, message, file, link } = await setup();
    const other = await request(acme);
    const sent = await message(acme.tenantId, own.id, acme.gc.id);
    const upload = await file(acme.tenantId, acme.gc.id, 'msg-file-other-request');
    await expect(
      link(acme.tenantId, upload.id, { request_id: other.id, message_id: sent.id }),
    ).rejects.toMatchObject(FOREIGN_KEY);
  });

  it('refuses a message file linked to another tenant message', async () => {
    const { acme, own, request, message, file, link } = await setup();
    const globex = await makeTenant(t.deps);
    const globexRequest = await request(globex);
    const foreign = await message(globex.tenantId, globexRequest.id, globex.gc.id);
    const upload = await file(acme.tenantId, acme.gc.id, 'msg-file-other-tenant');
    await expect(
      link(acme.tenantId, upload.id, { request_id: own.id, message_id: foreign.id }),
    ).rejects.toMatchObject(FOREIGN_KEY);
  });
});
