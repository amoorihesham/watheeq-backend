import { randomUUID } from 'node:crypto';
import { type Kysely, sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { insertAttachment } from '../src/attachments/queries.ts';
import { login } from '../src/auth/commands/login.ts';
import { resendVerification } from '../src/auth/commands/resend-verification.ts';
import { signup } from '../src/auth/commands/signup.ts';
import { verifyEmail } from '../src/auth/commands/verify-email.ts';
import type { DB } from '../src/platform/db/schema.ts';
import { decideErasureRequest } from '../src/privacy/commands/decide-erasure-request.ts';
import { acceptRequest } from '../src/requests/commands/accept-request.ts';
import { changeRequester } from '../src/requests/commands/change-requester.ts';
import { createRequest } from '../src/requests/commands/create-request.ts';
import { postMessage } from '../src/requests/commands/post-message.ts';
import { deactivateUser } from '../src/users/commands/deactivate-user.ts';
import { ERASURE_COLUMNS } from '../src/users/core/erasure-columns.ts';
import { testActor } from './support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from './support/deps.ts';
import { submitRequest } from './support/requests.ts';
import { makeTenant, TEST_PASSWORD } from './support/tenant.ts';

/**
 * FR-8.13 and ADR 0013 as a whole: after a person is erased, no column of the database holds
 * their name or their email, and a column added later cannot slip past unclassified.
 */
const t = useTestDeps();

type Column = { table: string; column: string; key: string };

/** Every `text`, `varchar`, `char`, `text[]`, `varchar[]`, and `jsonb` column of the public schema. */
async function textColumns(db: Kysely<DB>): Promise<Column[]> {
  const { rows } = await sql<{ table_name: string; column_name: string }>`
    SELECT table_name, column_name
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND (data_type IN ('text', 'character varying', 'character', 'json', 'jsonb')
            OR (data_type = 'ARRAY' AND udt_name IN ('_text', '_varchar', '_bpchar')))
       AND table_name IN (SELECT table_name FROM information_schema.tables
                           WHERE table_schema = 'public' AND table_type = 'BASE TABLE')
     ORDER BY table_name, column_name`.execute(db);
  return rows.map((r) => ({
    table: r.table_name,
    column: r.column_name,
    key: `${r.table_name}.${r.column_name}`,
  }));
}

/** The columns where some row holds any of the needles, as `table.column`, in any letter case. */
async function columnsHolding(db: Kysely<DB>, needles: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const c of await textColumns(db)) {
    for (const needle of needles) {
      const { rows } = await sql<{ n: string }>`
        SELECT count(*) AS n FROM ${sql.id(c.table)}
         WHERE ${sql.id(c.column)}::text ILIKE ${`%${needle}%`}`.execute(db);
      if (Number(rows[0]?.n) > 0) {
        found.push(c.key);
        break;
      }
    }
  }
  return found;
}

/** The link token of the verification email a sign-up queued for this address. */
async function verificationToken(email: string) {
  const row = await t.deps.db
    .selectFrom('users as u')
    .innerJoin('outbox_emails as e', (join) =>
      join.onRef('e.tenant_id', '=', 'u.tenant_id').onRef('e.user_id', '=', 'u.id'),
    )
    .select(['u.id', 'e.link_path'])
    .where('u.email', '=', email)
    .orderBy('e.id', 'desc')
    .executeTakeFirstOrThrow();
  return {
    userId: row.id,
    token: new URL(row.link_path ?? '', 'http://x').searchParams.get('token') ?? '',
  };
}

describe('the column walk', () => {
  /**
   * Zainab signs up, asks for a resend, verifies, submits a request that is accepted, uploads a
   * file she never attaches, writes a message naming herself with a file named after her, is
   * handed a colleague's request (so she is notified and emailed), logs in, and fails one login
   * last (a successful login deletes her failed attempts). She is then deactivated and erased.
   */
  async function zainab() {
    const tn = await makeTenant(t.deps, { domain: `trace-${randomUUID()}.sa` });
    const name = `Zainab Quraishi ${randomUUID().slice(0, 8)}`;
    const email = `zainab.${randomUUID().slice(0, 8)}@${tn.domain}`;
    await signup(t.deps, { email, name, locale: 'en' });
    await resendVerification(t.deps, { email });
    const { userId, token } = await verificationToken(email);
    await verifyEmail(t.deps, { token, password: TEST_PASSWORD });

    const actor = testActor(tn.tenantId, userId, ['requester']);
    const handler = testActor(tn.tenantId, tn.handlerOne.id, ['handler']);
    const gc = testActor(tn.tenantId, tn.gc.id, ['gc']);
    const { id: requestId } = await createRequest(t.deps, actor, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'Does the new overtime policy comply with the labour law?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    await acceptRequest(t.deps, gc, requestId, { handlerId: tn.handlerOne.id });
    const upload = async (uploadedBy: string, filename: string) =>
      (
        await insertAttachment(t.deps.db, {
          tenantId: tn.tenantId,
          uploadedBy,
          filename,
          contentType: 'application/pdf',
          sizeBytes: 10,
          storageKey: randomUUID(),
          uploadedAt: DEMO_INSTANT,
        })
      ).id;
    // An upload she never attached to anything: it keeps her name until the clean-up removes it.
    await upload(userId, `${name} passport.pdf`);
    await postMessage(t.deps, actor, requestId, {
      kind: 'thread',
      body: `This is ${name}, my address is ${email}.`,
      attachmentIds: [await upload(userId, `${name} contract.pdf`)],
      answersMessageId: null,
    });
    await postMessage(t.deps, handler, requestId, {
      kind: 'thread',
      body: 'Received, thank you.',
      attachmentIds: [],
      answersMessageId: null,
    });
    // A colleague's request is handed to her, which notifies and emails her.
    const colleague = await submitRequest(t.deps, tn, 'Colleague');
    await changeRequester(t.deps, gc, colleague.id, { name: null, email });
    await login(t.deps, { email, password: TEST_PASSWORD, ip: '10.0.0.9' });
    // Last, because a successful login deletes her failed attempts: the erasure then meets them.
    await login(t.deps, { email, password: 'wrong-password-entirely', ip: '10.0.0.9' }).catch(
      () => undefined,
    );
    await t.deps.db
      .insertInto('operator_login_failures')
      .values({ email, ip: '10.0.0.9', failed_at: t.deps.now() })
      .execute();
    const itAdmin = testActor(tn.tenantId, tn.itAdmin.id, ['it_admin']);
    return { tn, userId, name, email, itAdmin, gc };
  }

  it('finds neither the name nor the email anywhere after an erasure', async () => {
    const { tn, userId, name, email, itAdmin, gc } = await zainab();
    // The walk can see her: before the erasure, every `erased` column that can hold a name or an
    // address holds hers, so a column classified `erased` that the erasure does not clear turns
    // the walk red (the classification list is the walk's input, not a second copy of the clearing).
    const before = await columnsHolding(t.deps.db, [name, email]);
    const byRow = ['users.password_hash', 'outbox_emails.link_path'];
    const expected = Object.entries(ERASURE_COLUMNS)
      .filter(([key, kind]) => kind === 'erased' && !byRow.includes(key))
      .map(([key]) => key)
      .sort();
    expect(expected.length).toBeGreaterThan(0);
    expect(before.filter((key) => expected.includes(key)).sort()).toEqual(expected);
    // Those two hold a hash and a link, not her name, so they are checked by her rows.
    expect(
      (
        await t.deps.db
          .selectFrom('users')
          .select('password_hash')
          .where('id', '=', userId)
          .executeTakeFirstOrThrow()
      ).password_hash,
    ).not.toBeNull();
    expect(
      await t.deps.db
        .selectFrom('outbox_emails')
        .select('id')
        .where('user_id', '=', userId)
        .where('link_path', 'is not', null)
        .execute(),
    ).not.toHaveLength(0);
    expect(await getNotificationCount(tn.tenantId, userId)).toBeGreaterThan(0);

    await deactivateUser(t.deps, itAdmin, userId);
    await decideErasureRequest(t.deps, gc, { userId, decision: 'carry_out', reason: null });

    expect(await columnsHolding(t.deps.db, [name, email])).toEqual([]);
    const rows = await t.deps.db
      .selectFrom('outbox_emails')
      .select('id')
      .where('user_id', '=', userId)
      .execute();
    expect(rows).toEqual([]);
  });

  it('finds neither the name nor the email after deactivating a person who never finished sign-up', async () => {
    const tn = await makeTenant(t.deps, { domain: `trace-${randomUUID()}.sa` });
    const name = `Layla Haddad ${randomUUID().slice(0, 8)}`;
    const email = `layla.${randomUUID().slice(0, 8)}@${tn.domain}`;
    await signup(t.deps, { email, name, locale: 'en' });
    await login(t.deps, { email, password: 'wrong-password-entirely', ip: '10.0.0.8' }).catch(
      () => undefined,
    );
    await resendVerification(t.deps, { email });
    const { userId } = await verificationToken(email);
    expect(await columnsHolding(t.deps.db, [name, email])).toEqual(
      expect.arrayContaining(['users.name', 'users.email', 'verification_resends.email']),
    );

    await deactivateUser(t.deps, testActor(tn.tenantId, tn.itAdmin.id, ['it_admin']), userId);

    expect(await columnsHolding(t.deps.db, [name, email])).toEqual([]);
  });

  async function getNotificationCount(tenantId: string, userId: string) {
    const row = await t.deps.db
      .selectFrom('notifications')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }
});

describe('the column classification', () => {
  it('classifies every text, varchar, text[], and jsonb column as erased, company record, or never personal', async () => {
    // The owner sees every table; the app login cannot see schema_migrations (ADR 0016).
    const keys = (await textColumns(t.ownerDb)).map((c) => c.key);

    const unclassified = keys.filter((k) => !(k in ERASURE_COLUMNS));
    const gone = Object.keys(ERASURE_COLUMNS).filter((k) => !keys.includes(k));

    expect(
      unclassified,
      'add each to ERASURE_COLUMNS in src/users/core/erasure-columns.ts',
    ).toEqual([]);
    expect(gone, 'remove each from ERASURE_COLUMNS').toEqual([]);
  });
});
