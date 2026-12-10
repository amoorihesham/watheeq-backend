import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { signup } from '../../auth/commands/signup.ts';
import { Refusal } from '../../core/refusal.ts';
import { insertEmailDomainIfFree } from '../queries.ts';
import { addEmailDomain } from './add-email-domain.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let other: Awaited<ReturnType<typeof makeTenant>>;

const admin = () => testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
const unique = (label: string) => `${label}-${randomUUID()}.sa`;

const domainRows = (domain: string) =>
  t.deps.db
    .selectFrom('email_domains')
    .select(['tenant_id', 'domain'])
    .where('domain', '=', domain)
    .execute();

const eventsOf = (tenantId: string, action: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenantId)
    .where('action', '=', action)
    .execute();

async function refusalOf(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
}

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: unique('add-domain') });
  other = await makeTenant(t.deps, { domain: unique('add-domain-other') });
});

describe('addEmailDomain', () => {
  it('registers the domain, writes its event, and lets an address on it sign up', async () => {
    const domain = unique('fresh');

    const id = await addEmailDomain(t.deps, admin(), { domain });

    expect(await domainRows(domain)).toEqual([{ tenant_id: tenant.tenantId, domain }]);
    expect(await eventsOf(tenant.tenantId, 'email_domain.added')).toContainEqual({
      actor_id: tenant.tenantAdmin.id,
      target_type: 'email_domain',
      target_id: id,
      data: { domain },
    });
    const email = `omar@${domain}`;
    await signup(t.deps, { email, name: 'Omar', locale: 'en' });
    const account = await t.deps.db
      .selectFrom('users')
      .select('tenant_id')
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    expect(account.tenant_id).toBe(tenant.tenantId);
  });

  it('lets the IT-Admin register a domain', async () => {
    const domain = unique('by-it');
    const itAdmin = testActor(tenant.tenantId, tenant.tenantAdmin.id, ['it_admin']);

    await addEmailDomain(t.deps, itAdmin, { domain });

    expect(await domainRows(domain)).toHaveLength(1);
  });

  it('stores ACME.sa lowercase', async () => {
    const label = randomUUID();

    await addEmailDomain(t.deps, admin(), { domain: `ACME-${label}.sa` });

    expect(await domainRows(`acme-${label}.sa`)).toHaveLength(1);
  });

  it('refuses a public email provider with 422 public_email_domain and writes nothing', async () => {
    const before = await eventsOf(tenant.tenantId, 'email_domain.added');

    const refusal = await refusalOf(addEmailDomain(t.deps, admin(), { domain: 'gmail.com' }));

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'domain', code: 'public_email_domain' }]);
    expect(await domainRows('gmail.com')).toEqual([]);
    expect(await eventsOf(tenant.tenantId, 'email_domain.added')).toEqual(before);
  });

  it.each(['acme', 'acme.sa.'])('refuses %s with 422 invalid_value', async (domain) => {
    const refusal = await refusalOf(addEmailDomain(t.deps, admin(), { domain }));

    expect(refusal.kind).toBe('invalid');
    expect(refusal.errors).toEqual([{ field: 'domain', code: 'invalid_value' }]);
    expect(await domainRows(domain)).toEqual([]);
  });

  it('refuses a domain this tenant holds, and one another tenant holds, with 409 domain_taken', async () => {
    const mine = unique('mine');
    const theirs = unique('theirs');
    await addEmailDomain(t.deps, admin(), { domain: mine });
    await addEmailDomain(
      t.deps,
      testActor(other.tenantId, other.tenantAdmin.id, ['tenant_admin']),
      {
        domain: theirs,
      },
    );

    const eventsBefore = await eventsOf(tenant.tenantId, 'email_domain.added');
    for (const domain of [mine, theirs]) {
      const refusal = await refusalOf(addEmailDomain(t.deps, admin(), { domain }));
      expect(refusal).toMatchObject({ kind: 'conflict', code: 'domain_taken' });
    }

    expect(await domainRows(mine)).toEqual([{ tenant_id: tenant.tenantId, domain: mine }]);
    expect(await domainRows(theirs)).toEqual([{ tenant_id: other.tenantId, domain: theirs }]);
    expect(await eventsOf(tenant.tenantId, 'email_domain.added')).toEqual(eventsBefore);
  });

  it.each([
    ['gc', () => tenant.gc.id],
    ['handler', () => tenant.handlerOne.id],
  ] as const)('refuses a %s with 403 and writes nothing', async (role, userId) => {
    const domain = unique('forbidden');

    const refusal = await refusalOf(
      addEmailDomain(t.deps, testActor(tenant.tenantId, userId(), [role]), { domain }),
    );

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect(await domainRows(domain)).toEqual([]);
  });

  // Guard: the ON CONFLICT DO NOTHING in `insertEmailDomainIfFree` (organization/queries.ts).
  // With a plain insert the loser's unique violation escapes as a defect (500), not a 409.
  it('gives two tenants racing for one domain one row and one 409', async () => {
    const domain = unique('race');
    const eventsBefore = await eventsOf(other.tenantId, 'email_domain.added');
    const winner = await heldOpen(t.deps.db, (tx) =>
      insertEmailDomainIfFree(tx, tenant.tenantId, domain, t.deps.now()),
    );

    const loser = refusalOf(
      addEmailDomain(t.deps, testActor(other.tenantId, other.tenantAdmin.id, ['tenant_admin']), {
        domain,
      }),
    );
    await waitForLockWaiters(t.deps.db, 1);
    winner.release();
    await winner.done;

    expect(await loser).toMatchObject({ kind: 'conflict', code: 'domain_taken' });
    expect(await domainRows(domain)).toEqual([{ tenant_id: tenant.tenantId, domain }]);
    expect(await eventsOf(other.tenantId, 'email_domain.added')).toEqual(eventsBefore);
  });
});
