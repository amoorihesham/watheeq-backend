import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { defaultCalendar } from '../core/default-calendar.ts';
import { DEFAULT_SLA_POLICIES } from '../core/default-sla-policies.ts';
import { insertCalendar, insertSlaPolicies, insertTenant } from '../queries.ts';

/**
 * The tenant row with the defaults every tenant starts with: the FR-1.2 calendar and the FR-1.4
 * SLA table. The one place that says what a new tenant holds, shared by `provisionTenant` (seeds
 * and scripts) and `createTenant` (the operator's endpoint). It opens no transaction: the tenant
 * exists only if the caller's does, and the caller adds domains and people.
 */
export async function buildTenant(tx: Transaction<DB>, name: string, at: Date): Promise<string> {
  const tenantId = await insertTenant(tx, name, at);
  await insertCalendar(tx, tenantId, defaultCalendar(at), at);
  await insertSlaPolicies(tx, tenantId, DEFAULT_SLA_POLICIES, at);
  return tenantId;
}
