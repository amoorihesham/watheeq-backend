import { hashPassword } from '../../src/auth/password.ts';
import type { Role } from '../../src/core/permissions.ts';
import type { Deps } from '../../src/deps.ts';
import { provisionTenant } from '../../src/organization/commands/provision-tenant.ts';
import { demoTenant } from '../../src/scripts/demo-tenant.ts';

/** The password of every user `makeTenant()` creates. */
export const TEST_PASSWORD = 'correct-horse-battery';

/**
 * scrypt cost of every hash a test makes: N = 2^10, about 1 ms instead of 230 ms. `testDeps` sets
 * it as `PASSWORD_LOG2_N`, so the commands hash and check a missing account's dummy at this cost too.
 */
export const TEST_LOG2_N = 10;

let testPasswordHash: string | undefined;
/**
 * The hash of TEST_PASSWORD, shared by every user the tests create, as the demo seed's users share
 * theirs. It is stored at a cheap scrypt cost: `verifyPassword` reads the cost from the stored
 * hash, so every test login is about a millisecond, while production hashes keep N = 2^17.
 * At the production cost a test that logs in a dozen times took 5 s in CI and timed out.
 */
export async function testPasswordHashOf(): Promise<string> {
  testPasswordHash ??= await hashPassword(TEST_PASSWORD, TEST_LOG2_N);
  return testPasswordHash;
}

let made = 0;

type DemoRoster = ReturnType<typeof demoTenant>['roster'];
type TenantOptions = { name?: string; domain?: string };

/**
 * The one builder behind `makeTenant`, `makeTenantWithoutGc`, and `makeTenantWithoutSection`: it
 * provisions the named people of the demo roster, and the section "Commercial" only when asked
 * (its manager and handler must then be among the people). Returns each person by roster key.
 */
async function provisionDemoTenant<K extends keyof DemoRoster>(
  deps: Pick<Deps, 'db' | 'now'>,
  { name, domain }: TenantOptions,
  people: readonly K[],
  withSection: boolean,
) {
  made++;
  const { roster, input } = demoTenant(
    name ?? `Tenant ${made}`,
    domain ?? `tenant-${made}.sa`,
    await testPasswordHashOf(),
  );
  const result = await provisionTenant(deps, {
    name: input.name,
    domain: input.domain,
    users: people.map((key) => roster[key]),
    ...(withSection ? { sections: input.sections } : {}),
  });
  if (!result.created) throw new Error(`${input.domain} already belongs to a tenant`);
  const userOf = ({ email }: { email: string }) => {
    const user = result.users.find((u) => u.email === email);
    if (!user) throw new Error(`No user ${email}`);
    return user;
  };
  const users = Object.fromEntries(people.map((key) => [key, userOf(roster[key])])) as Record<
    K,
    { id: string; email: string }
  >;
  return { tenantId: result.tenantId, domain: input.domain, ...users };
}

/**
 * A new tenant built exactly as `pnpm seed:demo` builds Acme: default calendar, default SLA
 * table, a Tenant-Admin, an IT-Admin, a GC, two handlers, and the section "Commercial" with its
 * manager and one more handler, each able to log in with TEST_PASSWORD.
 * A new tenant has no holidays; the seed's Acme also picks the five suggestions, this one does not.
 * Each call gets its own domain, `tenant-N.sa`.
 */
export function makeTenant(deps: Pick<Deps, 'db' | 'now'>, options: TenantOptions = {}) {
  return provisionDemoTenant(
    deps,
    options,
    [
      'tenantAdmin',
      'itAdmin',
      'gc',
      'handlerOne',
      'handlerTwo',
      'sectionManager',
      'commercialHandler',
    ],
    true,
  );
}

/**
 * `makeTenant()` without the Commercial section and its two people: the five users every tenant
 * had before phase 8, all section-less. For a test that builds its own sections and section
 * managers, which would otherwise collide with the seeded ones, and for the FR-1.8 checks (a
 * tenant with no sections works as before).
 */
export function makeTenantWithoutSection(
  deps: Pick<Deps, 'db' | 'now'>,
  options: TenantOptions = {},
) {
  return provisionDemoTenant(
    deps,
    options,
    ['tenantAdmin', 'itAdmin', 'gc', 'handlerOne', 'handlerTwo'],
    false,
  );
}

/**
 * A tenant not yet ready for requests: the five-user roster without the GC, so it has a
 * Tenant-Admin, an IT-Admin, and two handlers (FR-1.10). `appointGc` makes it ready.
 */
export function makeTenantWithoutGc(deps: Pick<Deps, 'db' | 'now'>, options: TenantOptions = {}) {
  return provisionDemoTenant(
    deps,
    options,
    ['tenantAdmin', 'itAdmin', 'handlerOne', 'handlerTwo'],
    false,
  );
}

/**
 * The tenant an operator hands over before anything is set up: the default calendar and SLA
 * table and one Tenant-Admin, with no email domain, no GC, and no one else. The Tenant-Admin
 * adds the domain and invites the team (phase 7's first exit demo).
 */
export async function makeBareTenant(
  deps: Pick<Deps, 'db' | 'now'>,
  { name }: { name?: string } = {},
) {
  made++;
  const tenantName = name ?? `Tenant ${made}`;
  // The domain only shapes the Tenant-Admin's address; it is not registered for the tenant.
  const { roster } = demoTenant(tenantName, `bare-${made}.sa`, await testPasswordHashOf());
  const result = await provisionTenant(deps, {
    name: tenantName,
    users: [roster.tenantAdmin],
  });
  if (!result.created) throw new Error('A tenant with no domain is always new');
  const tenantAdmin = result.users.find((u) => u.email === roster.tenantAdmin.email);
  if (!tenantAdmin) throw new Error(`No user ${roster.tenantAdmin.email}`);
  return { tenantId: result.tenantId, tenantAdmin };
}

/**
 * An active, verified requester on the tenant's domain, as sign-up and verification leave one,
 * able to log in with TEST_PASSWORD. `makeTenant()` makes none, because the seed makes none.
 */
export function addRequester(
  deps: Pick<Deps, 'db' | 'now'>,
  tenant: { tenantId: string; domain: string },
  name: string,
) {
  return addUser(deps, tenant, name, 'requester');
}

/** An active user with one role, able to log in with TEST_PASSWORD, for roles the seed lacks. */
export async function addUser(
  deps: Pick<Deps, 'db' | 'now'>,
  tenant: { tenantId: string; domain: string },
  name: string,
  role: Role,
) {
  const email = `${name.toLowerCase()}@${tenant.domain}`;
  const at = deps.now();
  const { id } = await deps.db
    .insertInto('users')
    .values({
      tenant_id: tenant.tenantId,
      email,
      name,
      password_hash: await testPasswordHashOf(),
      status: 'active',
      created_at: at,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await deps.db
    .insertInto('role_grants')
    .values({ tenant_id: tenant.tenantId, user_id: id, role, granted_at: at })
    .execute();
  return { id, email, name };
}
