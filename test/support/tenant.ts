import { hashPassword } from '../../src/auth/password.ts';
import type { Role } from '../../src/core/permissions.ts';
import type { Deps } from '../../src/deps.ts';
import { provisionTenant } from '../../src/organization/commands/provision-tenant.ts';
import { demoTenant } from '../../src/scripts/demo-tenant.ts';

/** The password of every user `makeTenant()` creates. */
export const TEST_PASSWORD = 'correct-horse-battery';

let testPasswordHash: Promise<string> | undefined;
/**
 * The hash of TEST_PASSWORD, made once per test file: each scrypt call costs about 230 ms, and
 * every tenant's four users share it, as the demo seed's users share theirs.
 */
export function testPasswordHashOf(): Promise<string> {
  testPasswordHash ??= hashPassword(TEST_PASSWORD);
  return testPasswordHash;
}

let made = 0;

/**
 * A new tenant built exactly as `pnpm seed:demo` builds Acme: default calendar, default SLA
 * table, a Tenant-Admin, a GC, and two handlers, each able to log in with TEST_PASSWORD.
 * Each call gets its own domain, `tenant-N.sa`.
 */
export async function makeTenant(
  deps: Pick<Deps, 'db' | 'now'>,
  { name, domain }: { name?: string; domain?: string } = {},
) {
  made++;
  const { roster, input } = demoTenant(
    name ?? `Tenant ${made}`,
    domain ?? `tenant-${made}.sa`,
    await testPasswordHashOf(),
  );
  const result = await provisionTenant(deps, input);
  if (!result.created) throw new Error(`${input.domain} already belongs to a tenant`);

  const userOf = ({ email }: { email: string }) => {
    const user = result.users.find((u) => u.email === email);
    if (!user) throw new Error(`No user ${email}`);
    return user;
  };
  return {
    tenantId: result.tenantId,
    domain: input.domain,
    tenantAdmin: userOf(roster.tenantAdmin),
    gc: userOf(roster.gc),
    handlerOne: userOf(roster.handlerOne),
    handlerTwo: userOf(roster.handlerTwo),
  };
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
