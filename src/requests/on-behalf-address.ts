import { permissionsOf } from '../core/permissions.ts';
import type { Db } from '../platform/db/db.ts';
import type { UserStatus } from '../platform/db/schema.ts';
import type { OnBehalfAddress } from './core/on-behalf.ts';
import { findTenantUserByEmail, isDomainOfTenant, isEmailHeldElsewhere } from './queries.ts';

/** The tenant's account behind an address, as `GET /requesters/lookup` shows it. */
export type OnBehalfAccount = {
  id: string;
  name: string | null;
  erased: boolean;
  status: UserStatus;
};

/**
 * Loads what `canBeLoggedFor` judges about one typed `onBehalfOf.email`, plus the tenant's
 * account behind it, if any. `GET /requesters/lookup` and `POST /requests` with `onBehalfOf` both read through
 * it, so the lookup and the submit see the same facts.
 * The match is on the whole address, case-insensitive (emails are stored lowercase); nothing
 * about another tenant's user leaves this function but the fact that one holds the address.
 */
export async function onBehalfAddressOf(
  db: Db,
  tenantId: string,
  typedEmail: string,
  now: Date,
): Promise<{ address: OnBehalfAddress; account: OnBehalfAccount | null }> {
  const email = typedEmail.toLowerCase();
  const user = await findTenantUserByEmail(db, tenantId, email, now);
  if (user) {
    return {
      address: {
        kind: 'account',
        deactivated: user.status === 'deactivated',
        permissions: permissionsOf(user.roles),
      },
      account: {
        id: user.id,
        name: user.name,
        erased: user.erased_at !== null,
        status: user.status,
      },
    };
  }
  if (await isEmailHeldElsewhere(db, tenantId, email)) {
    return { address: { kind: 'held_elsewhere' }, account: null };
  }
  const domain = email.slice(email.lastIndexOf('@') + 1);
  const domainRegistered = await isDomainOfTenant(db, tenantId, domain);
  return { address: { kind: 'none', domainRegistered }, account: null };
}
