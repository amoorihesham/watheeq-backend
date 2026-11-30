import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { canBeLoggedFor, canLogOnBehalf } from '../core/on-behalf.ts';
import { type OnBehalfAccount, onBehalfAddressOf } from '../on-behalf-address.ts';
import { takeLookupSlot } from './take-lookup-slot.ts';

export type LookupRequesterAnswer = {
  account: { person: Omit<OnBehalfAccount, 'status'>; status: OnBehalfAccount['status'] } | null;
  canBeLogged: boolean;
};

/**
 * Checks one exact address before a handler logs a request on behalf of its owner (FR-3.1,
 * FR-3.4, issue #20), so a typo on a registered domain is caught before it prepares an account
 * for an inbox nobody reads.
 *
 * The caller learns about the one address they typed and nothing else (FR-R10): no partial or
 * name matching, and at most 60 lookups an hour, so a session cannot test addresses in bulk.
 * An address another tenant holds answers like an unknown address on an unregistered domain
 * (NFR-3). `canBeLogged` is `canBeLoggedFor`, the rule `POST /requests` applies to
 * `onBehalfOf.email`.
 *
 * The count is the only write (`takeLookupSlot`, the budget `POST /requests` with `onBehalfOf`
 * shares); then the answer is read. A refused call (403 or 429) is not counted.
 */
export async function lookupRequester(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: { email: string },
): Promise<LookupRequesterAnswer> {
  if (!canLogOnBehalf(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  const at = now();
  await takeLookupSlot({ db }, actor, at);

  const { address, account } = await onBehalfAddressOf(db, actor.tenantId, input.email, at);
  return {
    account: account
      ? {
          person: { id: account.id, name: account.name, erased: account.erased },
          status: account.status,
        }
      : null,
    canBeLogged: canBeLoggedFor(address),
  };
}
