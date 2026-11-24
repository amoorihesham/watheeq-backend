import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, withoutWaiting } from '../../../test/support/lock-waiters.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { insertResend, lockResendsOf, recentResendsOf } from '../queries.ts';
import { resendVerification } from './resend-verification.ts';
import { signup } from './signup.ts';
import { verifyEmail } from './verify-email.ts';

const t = useTestDeps();
let domain: string;
let gcEmail: string;

beforeAll(async () => {
  const tenant = await makeTenant(t.deps, { domain: `resend-${randomUUID()}.sa` });
  domain = tenant.domain;
  gcEmail = tenant.gc.email;
});

const minute = 60 * 1000;
const at = (ms: number) => ({ ...t.deps, now: fixedNow(new Date(t.deps.now().getTime() + ms)) });

/** The tokens in the verification emails queued for an address, oldest first. */
async function tokensFor(email: string) {
  const rows = await t.deps.db
    .selectFrom('outbox_emails as e')
    .innerJoin('users as u', (join) =>
      join.onRef('u.tenant_id', '=', 'e.tenant_id').onRef('u.id', '=', 'e.user_id'),
    )
    .select(['e.link_path', 'e.template'])
    .where('u.email', '=', email)
    .where('e.template', '=', 'verify_email')
    .orderBy('e.id')
    .execute();
  return rows.map(
    (row) => new URL(row.link_path ?? '', 'http://x').searchParams.get('token') ?? '',
  );
}

async function signedUp() {
  const email = `person-${randomUUID()}@${domain}`;
  await signup(t.deps, { email, name: 'Sara', locale: 'ar' });
  return email;
}

const PASSWORD = 'correct-horse-battery';
const tokenInvalid = { kind: 'bad_request', code: 'token_invalid' };

describe('resendVerification', () => {
  it('sends a new link that works, and the old link stops working', async () => {
    const email = await signedUp();

    await resendVerification(t.deps, { email: email.toUpperCase() });

    const [oldToken = '', newToken = '', ...more] = await tokensFor(email);
    expect(more).toEqual([]);
    expect(newToken).not.toBe(oldToken);
    await expect(
      verifyEmail(t.deps, { token: oldToken, password: PASSWORD }),
    ).rejects.toMatchObject(tokenInvalid);
    await verifyEmail(t.deps, { token: newToken, password: PASSWORD });
  });

  it('sends nothing to a verified account', async () => {
    const email = await signedUp();
    const [token = ''] = await tokensFor(email);
    await verifyEmail(t.deps, { token, password: PASSWORD });

    await resendVerification(t.deps, { email });

    expect(await tokensFor(email)).toEqual([token]);
  });

  it('sends nothing to an address with no account, and writes no email at all', async () => {
    const before = await t.deps.db.selectFrom('outbox_emails').select('id').execute();

    await resendVerification(t.deps, { email: `nobody-${randomUUID()}@${domain}` });

    expect(await t.deps.db.selectFrom('outbox_emails').select('id').execute()).toEqual(before);
  });

  it('sends nothing to an active seeded account', async () => {
    await resendVerification(t.deps, { email: gcEmail });

    expect(await tokensFor(gcEmail)).toEqual([]);
  });

  it('ends quietly for an unregistered domain, and limits it like any address', async () => {
    const email = `sara-${randomUUID()}@gmail.com`;
    for (let call = 0; call < 3; call++) {
      await expect(resendVerification(t.deps, { email })).resolves.toBeUndefined();
    }

    await expect(resendVerification(t.deps, { email })).rejects.toMatchObject({
      kind: 'rate_limited',
    });
  });

  it('reaches an account waiting for verification whose domain is no longer registered', async () => {
    const other = await makeTenant(t.deps, { domain: `removed-${randomUUID()}.sa` });
    const email = `person-${randomUUID()}@${other.domain}`;
    await signup(t.deps, { email, name: 'Sara', locale: 'ar' });
    await t.deps.db.deleteFrom('email_domains').where('domain', '=', other.domain).execute();

    await resendVerification(t.deps, { email });

    expect(await tokensFor(email)).toHaveLength(2);
  });

  it('refuses the fourth call within an hour with the wait until the first leaves the window', async () => {
    const email = await signedUp();
    await resendVerification(t.deps, { email });
    await resendVerification(at(10 * minute), { email });
    await resendVerification(at(20 * minute), { email });

    await expect(resendVerification(at(30 * minute), { email })).rejects.toMatchObject({
      kind: 'rate_limited',
      code: 'too_many_attempts',
      retryAfterSeconds: 30 * 60,
    });
    // The refused call sent nothing: one sign-up email and three resends.
    expect(await tokensFor(email)).toHaveLength(4);
  });

  it('accepts a call again once the oldest leaves the hour, and refused calls do not count', async () => {
    const email = await signedUp();
    for (const offset of [0, 10, 20]) await resendVerification(at(offset * minute), { email });
    await expect(resendVerification(at(59 * minute), { email })).rejects.toMatchObject({
      retryAfterSeconds: 60,
    });

    await resendVerification(at(60 * minute), { email });
    await expect(resendVerification(at(61 * minute), { email })).rejects.toMatchObject({
      retryAfterSeconds: 9 * 60,
    });
  });

  it('limits an address with no account the same way, so the 429 reveals nothing', async () => {
    const email = `nobody-${randomUUID()}@${domain}`;
    for (let call = 0; call < 3; call++) await resendVerification(t.deps, { email });

    await expect(resendVerification(t.deps, { email })).rejects.toMatchObject({
      kind: 'rate_limited',
    });
  });

  it('lets only three of six calls at the same instant through', async () => {
    const email = await signedUp();

    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => resendVerification(t.deps, { email })),
    );

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(3);
    expect(await tokensFor(email)).toHaveLength(4);
  });
});

describe('the hourly count of different emails', () => {
  it('never waits for a call on another email that is pruning old rows', async () => {
    const hourAgo = new Date(t.deps.now().getTime() - 60 * minute);
    const first = `first-${randomUUID()}@${domain}`;
    await insertResend(t.deps.db, `old-${randomUUID()}@${domain}`, new Date(hourAgo.getTime() - 1));

    // The first call prunes the old row and is still open, holding its lock on that row.
    const call = await heldOpen(t.deps.db, async (tx) => {
      await lockResendsOf(tx, first);
      await recentResendsOf(tx, first, hourAgo);
    });
    try {
      const counted = await withoutWaiting(t.deps.db, (tx) =>
        recentResendsOf(tx, `second-${randomUUID()}@${domain}`, hourAgo),
      );
      expect(counted).toEqual([]);
    } finally {
      call.release();
    }
    await call.done;
  });

  it('does not count a row that is older than the hour but not yet pruned', async () => {
    const hourAgo = new Date(t.deps.now().getTime() - 60 * minute);
    const email = `stale-${randomUUID()}@${domain}`;
    await insertResend(t.deps.db, email, new Date(hourAgo.getTime() - 1));

    // Another call holds the old row while it prunes it, so this call skips it and must not count it.
    const other = await heldOpen(t.deps.db, (tx) =>
      recentResendsOf(tx, `other-${randomUUID()}@${domain}`, hourAgo),
    );
    try {
      expect(await withoutWaiting(t.deps.db, (tx) => recentResendsOf(tx, email, hourAgo))).toEqual(
        [],
      );
    } finally {
      other.release();
    }
    await other.done;
  });
});
