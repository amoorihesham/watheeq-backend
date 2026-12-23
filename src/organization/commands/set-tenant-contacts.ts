import type { OperatorActor } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import { type FieldError, Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { lockOperatorCaller } from '../../operators/commands/lock-operator-caller.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import { parseOperatorInput } from '../../operators/operator-input.ts';
import { tenantContactsSet } from '../core/tenant-events.ts';
import {
  type CustomerContactRow,
  findCustomerContactsOf,
  findTenantRowForUpdate,
  replaceCustomerContacts,
} from '../queries.ts';
import { findTenantAccess } from '../tenant-access.ts';

/** The `SetTenantContactsInput` body: the contract's schema has already checked its shape. */
export type SetTenantContactsInput = { contacts: CustomerContactRow[] };

const MIN_CONTACTS = 1;
const MAX_CONTACTS = 5;
const SOURCE = {
  operationId: 'setTenantContacts',
  listField: 'contacts',
  nameField: 'name',
} as const;

/**
 * Sets the tenant's customer contacts as a whole list (FR-O6.4, FR-O6.6): 1 to 5, each address
 * and name checked by `parseOperatorInput`, and an address twice (any case) is `invalid_value`
 * on the second one. Allowed in every state but deleting and deleted (409 `invalid_transition`):
 * a suspended or read-only tenant's contacts can still be fixed before a notice goes out. Writes
 * `tenant.contacts_set { count }` to the operator record only, never the tenant's, and no name or
 * address in it (ADR 0005). The same list again (same order) writes nothing.
 * Refuses in the order 403, 422, 404, 409. Locks the caller's operator row, then the tenant row
 * `FOR NO KEY UPDATE`: two sets at once queue, and the second replaces the first's list.
 */
export async function setTenantContacts(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  tenantId: string,
  input: SetTenantContactsInput,
): Promise<void> {
  requireOperatorPermission(actor, 'manage_tenant_account');
  const contacts = checkContacts(input.contacts);

  await db.transaction().execute(async (tx) => {
    await lockOperatorCaller(tx, actor, 'manage_tenant_account');
    if (!(await findTenantRowForUpdate(tx, tenantId))) throw new Refusal('not_found', 'not_found');
    const at = now();
    if ((await findTenantAccess(tx, tenantId, at)) === 'closed') {
      throw new Refusal('conflict', 'invalid_transition');
    }

    const current = await findCustomerContactsOf(tx, [tenantId]);
    const same =
      current.length === contacts.length &&
      current.every(
        (c, i) =>
          c.name === contacts[i]?.name &&
          c.email === contacts[i]?.email &&
          c.locale === contacts[i]?.locale,
      );
    if (same) return;

    await replaceCustomerContacts(tx, tenantId, contacts, at);
    await recordOperatorEvent(
      { db: tx, now },
      {
        operatorId: actor.operatorId,
        tenantId,
        ...tenantContactsSet({ id: tenantId, count: contacts.length }),
      },
    );
  });
}

/** The list's size, each contact's name and address, and a repeated address; 422 on any. */
function checkContacts(list: readonly CustomerContactRow[]): CustomerContactRow[] {
  if (list.length < MIN_CONTACTS || list.length > MAX_CONTACTS) {
    throw new Refusal('invalid', 'validation_failed', {
      errors: [{ field: 'contacts', code: list.length < MIN_CONTACTS ? 'too_few' : 'too_many' }],
    });
  }
  const errors: FieldError[] = [];
  const seen = new Set<string>();
  const checked: CustomerContactRow[] = [];
  list.forEach((contact, n) => {
    const parsed = parseOperatorInput(contact, SOURCE);
    if (!parsed.ok) {
      for (const field of parsed.fields) {
        errors.push({ field: `contacts[${n}].${field}`, code: 'invalid_format' });
      }
      return;
    }
    if (seen.has(parsed.email)) {
      errors.push({ field: `contacts[${n}].email`, code: 'invalid_value' });
      return;
    }
    seen.add(parsed.email);
    checked.push({ name: parsed.name, email: parsed.email, locale: contact.locale });
  });
  if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });
  return checked;
}
