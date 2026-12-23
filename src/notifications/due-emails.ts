import type { Deps } from '../deps.ts';
import { findQuietTenantIds } from '../organization/tenant-access.ts';
import type { ContactEmailRef } from './commands/send-contact-email.ts';
import type { OperatorEmailRef } from './commands/send-operator-email.ts';
import type { EmailRef } from './commands/send-outbox-email.ts';
import {
  selectDueContactEmailIds,
  selectDueEmailIds,
  selectDueOperatorEmailIds,
  selectTenantsWithDueHeldEmails,
} from './queries.ts';

/** The most emails one sweep pass sends; a longer backlog drains over the next passes. */
const BATCH_SIZE = 100;

/**
 * The pending emails whose time has come, oldest first. A quiet tenant (suspended, read-only, or
 * deleting) keeps its non-account emails pending: they are neither sent nor failed, and go out
 * once the tenant is open again (FR-O5.2).
 */
export async function findDueEmails({ db, now }: Pick<Deps, 'db' | 'now'>): Promise<EmailRef[]> {
  const at = now();
  const tenantIds = await selectTenantsWithDueHeldEmails(db, at);
  const quiet = await findQuietTenantIds(db, tenantIds, at);
  return selectDueEmailIds(db, at, BATCH_SIZE, [...quiet]);
}

/** The pending operator emails whose time has come, oldest first. */
export function findDueOperatorEmails({
  db,
  now,
}: Pick<Deps, 'db' | 'now'>): Promise<OperatorEmailRef[]> {
  return selectDueOperatorEmailIds(db, now(), BATCH_SIZE);
}

/** The pending customer contact emails whose time has come, oldest first. */
export function findDueContactEmails({
  db,
  now,
}: Pick<Deps, 'db' | 'now'>): Promise<ContactEmailRef[]> {
  return selectDueContactEmailIds(db, now(), BATCH_SIZE);
}
