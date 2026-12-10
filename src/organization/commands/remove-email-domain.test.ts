import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen } from '../../../test/support/lock-waiters.ts';
import { addUser, makeTenant, TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { login } from '../../auth/commands/login.ts';
import { signup } from '../../auth/commands/signup.ts';
import { Refusal } from '../../core/refusal.ts';
import { addEmailDomain } from './add-email-domain.ts';
import { removeEmailDomain } from './remove-email-domain.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let other: Awaited<ReturnType<typeof makeTenant>>;

const admin = () => testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);

const rowOf = (id: string) =>
  t.deps.db.selectFrom('email_domains').select('domain').where('id', '=', id).executeTakeFirst();

async function refusalOf(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
}

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `rm-domain-${randomUUID()}.sa` });
  other = await makeTenant(t.deps, { domain: `rm-domain-other-${randomUUID()}.sa` });
});

describe('removeEmailDomain', () => {
  it('removes the domain and writes its event; sign-up on it is then refused', async () => {
    const domain = `gone-${randomUUID()}.sa`;
    const id = await addEmailDomain(t.deps, admin(), { domain });

    await removeEmailDomain(t.deps, admin(), { domainId: id });

    expect(await rowOf(id)).toBeUndefined();
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select(['actor_id', 'target_type', 'data'])
      .where('tenant_id', '=', tenant.tenantId)
      .where('action', '=', 'email_domain.removed')
      .where('target_id', '=', id)
      .execute();
    expect(events).toEqual([
      { actor_id: tenant.tenantAdmin.id, target_type: 'email_domain', data: { domain } },
    ]);
    const refusal = await refusalOf(
      signup(t.deps, { email: `late@${domain}`, name: 'Late', locale: 'en' }),
    );
    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'email', code: 'domain_not_registered' }]);
  });

  it('keeps an existing account on the removed domain able to log in', async () => {
    const domain = `kept-${randomUUID()}.sa`;
    const id = await addEmailDomain(t.deps, admin(), { domain });
    const sara = await addUser(t.deps, { tenantId: tenant.tenantId, domain }, 'Sara', 'requester');

    await removeEmailDomain(t.deps, admin(), { domainId: id });

    const result = await login(t.deps, {
      email: sara.email,
      password: TEST_PASSWORD,
      ip: '203.0.113.9',
    });
    expect(result).toMatchObject({ tenantId: tenant.tenantId, userId: sara.id });
  });

  it("answers not_found for another tenant's domain and leaves it", async () => {
    const id = await addEmailDomain(
      t.deps,
      testActor(other.tenantId, other.tenantAdmin.id, ['tenant_admin']),
      { domain: `theirs-${randomUUID()}.sa` },
    );

    const refusal = await refusalOf(removeEmailDomain(t.deps, admin(), { domainId: id }));

    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
    expect(await rowOf(id)).toBeDefined();
  });

  it('answers not_found for an ID that does not exist', async () => {
    const refusal = await refusalOf(removeEmailDomain(t.deps, admin(), { domainId: randomUUID() }));

    expect(refusal.kind).toBe('not_found');
  });

  it.each([
    ['gc', () => tenant.gc.id],
    ['handler', () => tenant.handlerOne.id],
  ] as const)('refuses a %s with 403 and keeps the domain', async (role, userId) => {
    const id = await addEmailDomain(t.deps, admin(), { domain: `keep-${randomUUID()}.sa` });

    const refusal = await refusalOf(
      removeEmailDomain(t.deps, testActor(tenant.tenantId, userId(), [role]), { domainId: id }),
    );

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect(await rowOf(id)).toBeDefined();
  });

  // Guard: the unlocked findEmailDomain read before the permission check in remove-email-domain.ts.
  it('refuses a handler at once while another writer holds the domain row', async () => {
    const id = await addEmailDomain(t.deps, admin(), { domain: `held-${randomUUID()}.sa` });
    const held = await heldOpen(t.deps.db, (tx) =>
      tx.selectFrom('email_domains').select('id').where('id', '=', id).forUpdate().execute(),
    );
    const call = removeEmailDomain(
      t.deps,
      testActor(tenant.tenantId, tenant.handlerOne.id, ['handler']),
      { domainId: id },
    );
    let refusal: Refusal | undefined;

    // A refused caller must answer while the lock is held: waiting for it would be the defect.
    let timer: NodeJS.Timeout | undefined;
    const gaveUp = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('the refused caller waited behind the lock')),
        2000,
      );
    });
    try {
      refusal = await Promise.race([refusalOf(call), gaveUp]);
    } finally {
      clearTimeout(timer);
      held.release();
    }
    await held.done;

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect(await rowOf(id)).toBeDefined();
  });
});
