import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { canManageOrg } from './core/policies.ts';
import { findEmailDomains } from './queries.ts';

export type EmailDomainView = { id: string; domain: string; createdAt: string };

/** The tenant's registered email domains, oldest first, for `GET /email-domains` (FR-1.1). */
export async function listEmailDomains(
  { db }: Pick<Deps, 'db'>,
  actor: Actor,
): Promise<{ items: EmailDomainView[] }> {
  if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const rows = await findEmailDomains(db, actor.tenantId);
  return {
    items: rows.map((row) => ({
      id: row.id,
      domain: row.domain,
      createdAt: row.created_at.toISOString(),
    })),
  };
}

/** One of the tenant's domains as the reply of `POST /email-domains` shows it. */
export async function getEmailDomain(
  deps: Pick<Deps, 'db'>,
  actor: Actor,
  id: string,
): Promise<EmailDomainView> {
  const found = (await listEmailDomains(deps, actor)).items.find((item) => item.id === id);
  if (!found) throw new Refusal('not_found', 'not_found');
  return found;
}
