import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { normaliseEmailDomain } from '../core/email-domain-rules.ts';
import { canManageOrg } from '../core/policies.ts';
import { emailDomainAdded } from '../core/settings-events.ts';
import { insertEmailDomainIfFree } from '../queries.ts';

/**
 * Registers an email domain for the tenant (FR-1.1): people on it may then sign up, and be
 * invited, into this tenant. Returns the new domain's ID.
 * Refuses in the order of codebase.md section 5: 403, then the domain's shape and the public
 * provider list (422), then a domain any tenant already holds (409 `domain_taken`, never saying
 * whose). The unique index decides two tenants adding the same domain at once: the insert skips
 * the taken domain instead of failing, so the loser gets the same 409.
 */
export async function addEmailDomain(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: { domain: string },
): Promise<string> {
  if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const checked = normaliseEmailDomain(input.domain);
  if (checked.error) {
    throw new Refusal('invalid', 'validation_failed', { errors: [checked.error] });
  }

  return db.transaction().execute(async (tx) => {
    const id = await insertEmailDomainIfFree(tx, actor.tenantId, checked.domain, now());
    if (!id) throw new Refusal('conflict', 'domain_taken');
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        ...emailDomainAdded({ id, domain: checked.domain }),
      },
    );
    return id;
  });
}
