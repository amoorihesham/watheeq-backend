import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { allocateReference, insertRequest } from './queries.ts';

const t = useTestDeps();
const CHECK = { code: '23514' };
const UNIQUE = { code: '23505' };
const LATER = new Date(DEMO_INSTANT.getTime() + 3_600_000);

const hashOf = (token: string) => createHash('sha256').update(token).digest();

async function setup() {
  const db = t.deps.db;
  const acme = await makeTenant(t.deps);
  const invite = (userId: string, token: string, hash: Buffer = hashOf(token)) =>
    db
      .insertInto('invitations')
      .values({
        tenant_id: acme.tenantId,
        user_id: userId,
        token_hash: hash,
        expires_at: LATER,
        created_at: DEMO_INSTANT,
      })
      .execute();
  // The request row is built through insertRequest, then its logging columns are set the way the
  // phase 5 command will set them, in one statement, so the check sees both values together.
  const request = async (logged: { wasActive: boolean | null; by: string | null }) => {
    const row = await insertRequest(db, {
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
    return db
      .updateTable('requests')
      .set({
        logged_by: logged.by,
        channel: logged.by === null ? null : 'whatsapp',
        requester_was_active: logged.wasActive,
      })
      .where('id', '=', row.id)
      .execute();
  };
  return { acme, invite, request };
}

describe('invitations table', () => {
  it('accepts one invite per user and refuses a second one', async () => {
    const { acme, invite } = await setup();
    await expect(invite(acme.handlerOne.id, 'one')).resolves.toBeDefined();
    await expect(invite(acme.handlerOne.id, 'two')).rejects.toMatchObject(UNIQUE);
    await expect(invite(acme.handlerTwo.id, 'three')).resolves.toBeDefined();
  });

  it('refuses a duplicate token hash across users', async () => {
    const { acme, invite } = await setup();
    await invite(acme.handlerOne.id, 'same');
    await expect(invite(acme.handlerTwo.id, 'same')).rejects.toMatchObject(UNIQUE);
  });

  it('refuses a token hash that is not 32 bytes', async () => {
    const { acme, invite } = await setup();
    await expect(invite(acme.handlerOne.id, 'short', Buffer.alloc(8))).rejects.toMatchObject(CHECK);
  });
});

describe('requests.requester_was_active', () => {
  it('refuses a value on a self-submitted request', async () => {
    const { request } = await setup();
    await expect(request({ by: null, wasActive: true })).rejects.toMatchObject(CHECK);
    await expect(request({ by: null, wasActive: false })).rejects.toMatchObject(CHECK);
    await expect(request({ by: null, wasActive: null })).resolves.toBeDefined();
  });

  it('refuses a logged request without it, and accepts true or false', async () => {
    const { acme, request } = await setup();
    await expect(request({ by: acme.handlerOne.id, wasActive: null })).rejects.toMatchObject(CHECK);
    await expect(request({ by: acme.handlerOne.id, wasActive: true })).resolves.toBeDefined();
    await expect(request({ by: acme.handlerOne.id, wasActive: false })).resolves.toBeDefined();
  });
});
