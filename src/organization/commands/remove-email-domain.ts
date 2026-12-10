import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { canManageOrg } from '../core/policies.ts';
import { emailDomainRemoved } from '../core/settings-events.ts';
import { deleteEmailDomain, findEmailDomain, findEmailDomainForUpdate } from '../queries.ts';

/**
 * Removes one of the tenant's email domains (FR-1.1). Accounts already on it keep working; only
 * new sign-ups and on-domain invitations stop. Another tenant's ID is `not_found`, like an ID
 * that does not exist (404 before 403, codebase.md section 5).
 * The first read takes no lock, so a refused caller never waits behind a writer.
 */
export async function removeEmailDomain(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: { domainId: string },
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    // A refused caller must not take a lock: look up without one, refuse, then lock and re-read.
    const seen = await findEmailDomain(tx, actor.tenantId, input.domainId);
    if (!seen) throw new Refusal('not_found', 'not_found');
    if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
    const domain = await findEmailDomainForUpdate(tx, actor.tenantId, input.domainId);
    if (!domain) throw new Refusal('not_found', 'not_found');
    await deleteEmailDomain(tx, actor.tenantId, domain.id);
    await recordAuditEvent(
      { db: tx, now },
      { tenantId: actor.tenantId, actorId: actor.userId, ...emailDomainRemoved(domain) },
    );
  });
}
