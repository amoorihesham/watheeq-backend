import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import { createInvitedAccount } from '../../auth/commands/create-invited-account.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import { type FieldError, Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { lockOperatorCaller } from '../../operators/commands/lock-operator-caller.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import { parseOperatorInput } from '../../operators/operator-input.ts';
import { normaliseEmailDomain } from '../core/email-domain-rules.ts';
import { tenantCreated } from '../core/tenant-events.ts';
import {
  findTenantIdByDomain,
  insertEmailDomainIfFree,
  setTenantWatheeqAdmin,
} from '../queries.ts';
import { buildTenant } from './build-tenant.ts';

/** The `CreateTenantInput` body, already checked against the operator contract's schema. */
export type CreateTenantInput = {
  name: string;
  adminEmail: string;
  adminName: string;
  domain: string | null;
};

/**
 * Creates a tenant for an operator (FR-O2.1, FR-O2.2): the tenant with the defaults of
 * `buildTenant`, its optional first domain, and an `invited` Tenant-Admin through `auth`'s
 * `createInvitedAccount` with the tenant's `user_invited` email. Writes `tenant.created` and
 * `user.invited` to the tenant's record as Watheeq (`actorKind` `watheeq`, no actor, so the tenant
 * never learns which operator) and `tenant.created` to the operator record, in one transaction.
 * Returns the new tenant's ID.
 * Refuses in the order 403, 422, 409. The caller's row is locked and judged again inside the
 * transaction; an admin address on another tenant's domain is a 422 found right after, before
 * anything is written. The rows it inserts are new, so it waits only on the unique keys of the
 * domain and the address. A domain or an address that another call took first is 409 from the
 * unique constraint (the inserts skip the taken value instead of failing), so two creates racing
 * for one of them end with one tenant.
 */
export async function createTenant(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  input: CreateTenantInput,
): Promise<string> {
  requireOperatorPermission(actor, 'manage_tenants');
  const errors: FieldError[] = [];
  const name = input.name.trim();
  if (name === '') errors.push({ field: 'name', code: 'invalid_format' });
  const admin = parseOperatorInput(
    { email: input.adminEmail, name: input.adminName },
    { operationId: 'createTenant', nameField: 'adminName' },
  );
  if (!admin.ok) {
    for (const field of admin.fields) {
      errors.push({
        field: field === 'email' ? 'adminEmail' : 'adminName',
        code: 'invalid_format',
      });
    }
  }
  let domain: string | null = null;
  if (input.domain !== null) {
    const checked = normaliseEmailDomain(input.domain);
    if (checked.error) errors.push(checked.error);
    else domain = checked.domain;
  }
  if (errors.length > 0 || !admin.ok) {
    throw new Refusal('invalid', 'validation_failed', { errors });
  }

  return db.transaction().execute(async (tx) => {
    await lockOperatorCaller(tx, actor, 'manage_tenants');
    const at = now();
    const outsideDomains = domain === null || !admin.email.endsWith(`@${domain}`);
    // The domain being created is left to the 409 below; any other domain another tenant holds
    // keeps its people, as `inviteUser` refuses.
    const emailDomain = admin.email.slice(admin.email.lastIndexOf('@') + 1);
    if (emailDomain !== domain && (await findTenantIdByDomain(tx, emailDomain)) !== null) {
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'adminEmail', code: 'domain_not_registered' }],
      });
    }
    const tenantId = await buildTenant(tx, name, at);
    if (domain !== null && !(await insertEmailDomainIfFree(tx, tenantId, domain, at))) {
      throw new Refusal('conflict', 'domain_taken');
    }
    const made = await createInvitedAccount(
      { db: tx, now },
      {
        tenantId,
        email: admin.email,
        name: admin.name,
        outsideDomains,
        roles: ['tenant_admin'],
        grantedBy: null,
      },
    );
    if (!made) throw new Refusal('conflict', 'email_taken');
    await setTenantWatheeqAdmin(tx, tenantId, made.userId);

    const event = tenantCreated({ id: tenantId, name, domain });
    await recordAuditEvent(
      { db: tx, now },
      { tenantId, actorId: null, actorKind: 'watheeq', ...event },
    );
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId,
        actorId: null,
        actorKind: 'watheeq',
        action: 'user.invited',
        targetType: 'user',
        targetId: made.userId,
        data: {
          userId: made.userId,
          roles: ['tenant_admin'],
          outsideDomains,
        },
      },
    );
    await queueEmail(
      { db: tx, now },
      {
        tenantId,
        userId: made.userId,
        template: 'user_invited',
        linkPath: `/accept-invite?token=${made.token}`,
      },
    );
    await recordOperatorEvent(
      { db: tx, now },
      { operatorId: actor.operatorId, tenantId, ...event },
    );
    return tenantId;
  });
}
