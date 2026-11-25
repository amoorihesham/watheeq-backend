import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { allocateReference, insertRequest } from './queries.ts';

const t = useTestDeps();
const CHECK = { code: '23514' };
const FOREIGN_KEY = { code: '23503' };
const UNIQUE = { code: '23505' };
const LATER = new Date(DEMO_INSTANT.getTime() + 3_600_000);
const EARLIER = new Date(DEMO_INSTANT.getTime() - 3_600_000);

type PauseOverrides = {
  kind?: 'requester' | 'court';
  ended_at?: Date | null;
  next_hearing_date?: string | null;
  question_message_id?: string | null;
};

async function setup() {
  const db = t.deps.db;
  const acme = await makeTenant(t.deps);
  const request = async () =>
    insertRequest(db, {
      tenantId: acme.tenantId,
      reference: await allocateReference(db, acme.tenantId, DEMO_INSTANT),
      requesterId: acme.gc.id,
      loggedBy: null,
      channel: null,
      state: 'waiting_triage',
      serviceType: 'litigation_case',
      definitionVersion: 1,
      stageKey: 'new',
      noticeMinutes: 240,
      priority: 'normal',
      urgentReason: null,
      subject: 'Subject',
      description: 'Description',
      submittedAt: DEMO_INSTANT,
    });
  const message = (requestId: string, kind: 'question' | 'thread' = 'question') =>
    db
      .insertInto('messages')
      .values({
        tenant_id: acme.tenantId,
        request_id: requestId,
        author_id: acme.gc.id,
        kind,
        body: 'Which contract?',
        answers_message_id: null,
        send_back_from_stage_key: null,
        send_back_to_stage_key: null,
        created_at: DEMO_INSTANT,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
  const pause = (requestId: string, overrides: PauseOverrides = {}) =>
    db
      .insertInto('clock_pauses')
      .values({
        tenant_id: acme.tenantId,
        request_id: requestId,
        kind: 'court',
        started_at: DEMO_INSTANT,
        ended_at: null,
        next_hearing_date: '2026-12-01',
        question_message_id: null,
        ...overrides,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
  const question = (requestId: string) => message(requestId, 'question');
  return { acme, request, question, message, pause };
}

describe('clock_pauses table', () => {
  it('accepts a court pause with a hearing date and a requester pause with a question', async () => {
    const { request, question, pause } = await setup();
    const own = await request();
    const q = await question(own.id);
    await expect(pause(own.id, { ended_at: LATER })).resolves.toBeDefined();
    await expect(
      pause(own.id, { kind: 'requester', next_hearing_date: null, question_message_id: q.id }),
    ).resolves.toBeDefined();
  });

  it('refuses a second open pause on one request, and allows one after the first ends', async () => {
    const { request, question, pause } = await setup();
    const own = await request();
    const first = await pause(own.id);
    const q = await question(own.id);
    const requesterPause = {
      kind: 'requester',
      next_hearing_date: null,
      question_message_id: q.id,
    } as const;
    await expect(pause(own.id)).rejects.toMatchObject(UNIQUE);
    await expect(pause(own.id, requesterPause)).rejects.toMatchObject(UNIQUE);
    await t.deps.db
      .updateTable('clock_pauses')
      .set({ ended_at: LATER })
      .where('id', '=', first.id)
      .execute();
    await expect(pause(own.id, requesterPause)).resolves.toBeDefined();
    await expect(pause((await request()).id)).resolves.toBeDefined();
  });

  it('refuses a requester pause with no question, or with a hearing date', async () => {
    const { request, question, pause } = await setup();
    const own = await request();
    const q = await question(own.id);
    await expect(
      pause(own.id, { kind: 'requester', next_hearing_date: null, question_message_id: null }),
    ).rejects.toMatchObject(CHECK);
    await expect(
      pause(own.id, { kind: 'requester', question_message_id: q.id }),
    ).rejects.toMatchObject(CHECK);
  });

  it('refuses a court pause with no hearing date, or with a question', async () => {
    const { request, question, pause } = await setup();
    const own = await request();
    const q = await question(own.id);
    await expect(pause(own.id, { next_hearing_date: null })).rejects.toMatchObject(CHECK);
    await expect(pause(own.id, { question_message_id: q.id })).rejects.toMatchObject(CHECK);
  });

  it('refuses a question that belongs to another request', async () => {
    const { request, question, pause } = await setup();
    const own = await request();
    const other = await request();
    const q = await question(other.id);
    await expect(
      pause(own.id, { kind: 'requester', next_hearing_date: null, question_message_id: q.id }),
    ).rejects.toMatchObject(FOREIGN_KEY);
  });

  it('refuses a pause whose message is not a question', async () => {
    const { request, message, pause } = await setup();
    const own = await request();
    const thread = await message(own.id, 'thread');
    await expect(
      pause(own.id, { kind: 'requester', next_hearing_date: null, question_message_id: thread.id }),
    ).rejects.toMatchObject(FOREIGN_KEY);
  });

  it('refuses a second pause on the same question, even after the first ends', async () => {
    const { request, question, pause } = await setup();
    const own = await request();
    const q = await question(own.id);
    const asking = {
      kind: 'requester',
      next_hearing_date: null,
      question_message_id: q.id,
    } as const;
    await pause(own.id, { ...asking, ended_at: LATER });
    await expect(pause(own.id, asking)).rejects.toMatchObject(UNIQUE);
  });

  it('refuses an end before the start and accepts an end at the start', async () => {
    const { request, pause } = await setup();
    await expect(pause((await request()).id, { ended_at: EARLIER })).rejects.toMatchObject(CHECK);
    await expect(pause((await request()).id, { ended_at: DEMO_INSTANT })).resolves.toBeDefined();
  });

  it('refuses a request from another tenant', async () => {
    const { acme, request, pause } = await setup();
    const own = await request();
    const other = await makeTenant(t.deps);
    await expect(
      t.deps.db
        .insertInto('clock_pauses')
        .values({
          tenant_id: other.tenantId,
          request_id: own.id,
          kind: 'court',
          started_at: DEMO_INSTANT,
          ended_at: null,
          next_hearing_date: '2026-12-01',
          question_message_id: null,
        })
        .execute(),
    ).rejects.toMatchObject(FOREIGN_KEY);
    expect(acme.tenantId).not.toBe(other.tenantId);
    await expect(pause(own.id)).resolves.toBeDefined();
  });
});
