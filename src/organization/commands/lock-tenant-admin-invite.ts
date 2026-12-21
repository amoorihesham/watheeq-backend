import type { Transaction } from 'kysely';
import { lockInvitedAccount } from '../../auth/commands/lock-invited-account.ts';
import { Refusal } from '../../core/refusal.ts';
import type { DB } from '../../platform/db/schema.ts';
import { findFirstTenantAdminsOf } from '../queries.ts';

/**
 * Finds the tenant's first Tenant-Admin and locks the account's row, for the two operator calls
 * that fix its invite. 404 when the tenant has no such account (no tenant, or none ever invited),
 * 409 `invite_accepted` once the account is no longer `invited`, judged on the locked row.
 * The first admin is read unlocked and is the oldest account holding the role, so it cannot change
 * under the lock.
 */
export async function lockTenantAdminInvite(tx: Transaction<DB>, tenantId: string) {
  const [admin] = await findFirstTenantAdminsOf(tx, [tenantId]);
  if (!admin) throw new Refusal('not_found', 'not_found');
  const account = await lockInvitedAccount(tx, { tenantId, userId: admin.user_id });
  if (!account) throw new Refusal('not_found', 'not_found');
  if (!account.invited) throw new Refusal('conflict', 'invite_accepted');
  return { userId: admin.user_id, outsideDomains: account.outsideDomains };
}
