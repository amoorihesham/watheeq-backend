import { randomUUID } from 'node:crypto';
import type { Deps } from '../../src/deps.ts';
import { createTenant } from '../../src/organization/commands/create-tenant.ts';
import type { Db } from '../../src/platform/db/db.ts';
import { DEMO_INSTANT } from './deps.ts';
import { addActiveOperator } from './operators.ts';

/**
 * A tenant an operator made through `createTenant`: its one Tenant-Admin is `invited`, with a link
 * queued. `domain` null leaves the tenant without a domain.
 */
export async function makeInvitedTenant(
  deps: Pick<Deps, 'db' | 'now' | 'config'>,
  options: { domain?: string | null; adminEmail?: string } = {},
) {
  const operator = await addActiveOperator(deps, { at: DEMO_INSTANT, role: 'owner' });
  const domain = options.domain === undefined ? `invited-${randomUUID()}.sa` : options.domain;
  const adminEmail = options.adminEmail ?? `admin-${randomUUID()}@${domain ?? 'no-domain.sa'}`;
  const tenantId = await createTenant(
    deps,
    { operatorId: operator.operatorId, role: 'owner' },
    { name: 'Invited Tenant', adminEmail, adminName: 'Layla', domain },
  );
  const admin = await deps.db
    .selectFrom('users')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .executeTakeFirstOrThrow();
  return { tenantId, adminId: admin.id, adminEmail, domain, operator };
}

/** The token in the newest invitation email queued for the user, sent or not. */
export async function newestInviteToken(db: Db, userId: string): Promise<string> {
  const row = await db
    .selectFrom('outbox_emails')
    .select('link_path')
    .where('user_id', '=', userId)
    .where('template', '=', 'user_invited')
    .orderBy('id', 'desc')
    .executeTakeFirstOrThrow();
  return new URL(row.link_path ?? '', 'http://x').searchParams.get('token') ?? '';
}

export const ACCEPT_PASSWORD = 'a-long-unique-passphrase-42';
