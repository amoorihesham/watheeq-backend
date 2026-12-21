import type { Transaction } from 'kysely';
import { lockInvitedAccount } from '../../auth/commands/lock-invited-account.ts';
import { Refusal } from '../../core/refusal.ts';
import type { DB } from '../../platform/db/schema.ts';
import { findWatheeqAdminsOf } from '../queries.ts';

/**
 * Finds the account `createTenant` invited (`tenants.watheeq_admin_id`) and locks its row, for the
 * two operator calls that fix its invite. 404 when the tenant has no such account (no tenant, none
 * invited by Watheeq, or the account erased or deactivated), 409 `invite_accepted` once the account
 * is no longer `invited`, judged on the locked row. The id is set once when the tenant is created,
 * so it cannot change under the lock.
 */
export async function lockTenantAdminInvite(
  tx: Transaction<DB>,
  tenantId: string,
  lock: { movesAddress: boolean },
) {
  const [admin] = await findWatheeqAdminsOf(tx, [tenantId]);
  if (!admin || admin.email === null || admin.status === 'deactivated')
    throw new Refusal('not_found', 'not_found');
  const account = await lockInvitedAccount(tx, {
    tenantId,
    userId: admin.user_id,
    movesAddress: lock.movesAddress,
  });
  if (!account) throw new Refusal('not_found', 'not_found');
  if (!account.invited) throw new Refusal('conflict', 'invite_accepted');
  return { userId: admin.user_id, email: account.email, outsideDomains: account.outsideDomains };
}
