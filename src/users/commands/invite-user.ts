import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import { createInvitedAccount } from '../../auth/commands/create-invited-account.ts';
import type { Actor } from '../../core/actor.ts';
import type { Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { alertsGc, canInvite } from '../core/policies.ts';
import { findDomainOwner } from '../queries.ts';
import { findTenantGcId } from '../tenant-gc.ts';

/** The `InviteInput` body, already checked against the contract's schema. */
export type InviteUserInput = { email: string; name: string; roles: Role[] };

/**
 * Invites a person into the tenant (FR-2.2, FR-R6) and returns the new account's ID.
 * `roles` empty gives `requester`; otherwise exactly the roles listed.
 * Refuses in the order of codebase.md section 5: 403 from the roles alone, then the address's
 * domain, then 403 again for an address on no registered domain, 422 `domain_not_registered`
 * for another tenant's domain, and 409 `email_taken`. Another tenant's domain counts as
 * unregistered for the 403, so a caller without `org.manage` learns nothing about other tenants.
 * The 422 comes before the 409 for the same reason: the 409 would say that an address on another
 * tenant's domain has an account.
 * One transaction makes the account through `auth`'s `createInvitedAccount` (Q7), records
 * `user.invited` (one change, one event: no `role.granted`), queues the `user_invited` email
 * (the link only, NFR-2), and, when someone other than the GC gives `handler` or
 * `section_manager`, tells the GC (FR-R7).
 */
export async function inviteUser(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: InviteUserInput,
): Promise<string> {
  // The roles alone settle most refusals, before any read. An address on no registered domain
  // asks for more, which the transaction judges once it knows the domain.
  if (!canInvite(actor.permissions, input.roles, 'registered')) {
    throw new Refusal('forbidden', 'forbidden');
  }
  const email = input.email.toLowerCase();
  const domain = email.slice(email.lastIndexOf('@') + 1);
  // What is granted, once each: the route's schema refuses a repeat, but the command does not
  // rely on it, and the event must say what was written.
  const roles = [...new Set(input.roles)];
  const granted: Role[] = roles.length === 0 ? ['requester'] : roles;

  return db.transaction().execute(async (tx) => {
    const at = now();
    const owner = await findDomainOwner(tx, domain);
    const placement = owner === actor.tenantId ? 'registered' : 'unregistered';
    if (!canInvite(actor.permissions, roles, placement)) {
      throw new Refusal('forbidden', 'forbidden');
    }
    if (owner !== null && owner !== actor.tenantId) {
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'email', code: 'domain_not_registered' }],
      });
    }

    const made = await createInvitedAccount(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        email,
        name: input.name,
        outsideDomains: placement === 'unregistered',
        roles: granted,
        grantedBy: actor.userId,
      },
    );
    if (!made) throw new Refusal('conflict', 'email_taken');

    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'user.invited',
        targetType: 'user',
        targetId: made.userId,
        data: {
          userId: made.userId,
          roles,
          outsideDomains: placement === 'unregistered',
        },
      },
    );
    await queueEmail(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        userId: made.userId,
        template: 'user_invited',
        linkPath: `/accept-invite?token=${made.token}`,
      },
    );
    if (alertsGc(granted) && !actor.roles.includes('gc')) {
      const gcId = await findTenantGcId(tx, actor.tenantId, at);
      if (gcId) {
        await notifyUser(
          { db: tx, now },
          {
            tenantId: actor.tenantId,
            userId: gcId,
            kind: 'role_granted_by_other',
            requestId: null,
          },
        );
        await queueEmail(
          { db: tx, now },
          {
            tenantId: actor.tenantId,
            userId: gcId,
            template: 'role_granted_by_other',
            linkPath: '/team',
          },
        );
      }
    }
    return made.userId;
  });
}
