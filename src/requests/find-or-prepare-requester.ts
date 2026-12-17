import type { Transaction } from 'kysely';
import { prepareRequester } from '../auth/commands/prepare-requester.ts';
import type { Actor } from '../core/actor.ts';
import { type FieldError, Refusal } from '../core/refusal.ts';
import type { DB, UserStatus } from '../platform/db/schema.ts';
import { fixedNow } from '../platform/time/now.ts';
import { onBehalfErrors } from './core/on-behalf.ts';
import { onBehalfAddressOf } from './on-behalf-address.ts';

/** The person a request is for, as the logging found or made them. */
export type LoggedFor = { userId: string; status: UserStatus };

/**
 * Finds who a typed address is, or makes them, and says why not when the address cannot be the
 * requester of a request. The address is judged by `onBehalfAddressOf` and `onBehalfErrors`, the
 * rule `GET /requesters/lookup` answers with, so the check and the submit cannot disagree;
 * `fieldErrors` are the call's own, reported together with the address's in one 422. `prefix` is
 * the path the address's fields sit under in the call's body (`onBehalfOf.` for `createRequest`,
 * none for `changeRequester`).
 * A new address gets a prepared account. Two callers for one new address at once race on the
 * unique email: the unique index lets one insert win and the other get nothing back
 * (`ON CONFLICT DO NOTHING`, never an error), and the loser judges the address again, now finding
 * the winner's account, as sign-up does.
 * The account is read `FOR SHARE` in the caller's transaction (`findTenantUserByEmail`).
 */
export async function findOrPrepareRequester(
  tx: Transaction<DB>,
  at: Date,
  actor: Actor,
  person: { email: string; name: string | null },
  fieldErrors: FieldError[],
  prefix: string,
): Promise<LoggedFor> {
  const email = person.email.toLowerCase();
  const errorsOf = (address: Awaited<ReturnType<typeof onBehalfAddressOf>>['address']) =>
    onBehalfErrors(address, person.name).map((error) => ({
      ...error,
      field: error.field.replace(/^onBehalfOf\./, prefix),
    }));
  let { address, account } = await onBehalfAddressOf(tx, actor.tenantId, email, at);
  let errors = [...fieldErrors, ...errorsOf(address)];
  if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });

  if (account === null) {
    const userId = await prepareRequester(
      { db: tx, now: fixedNow(at) },
      { tenantId: actor.tenantId, email, name: person.name ?? '' },
    );
    if (userId !== null) return { userId, status: 'prepared' };
    // Lost the race: someone holds the address now, so judge it again.
    ({ address, account } = await onBehalfAddressOf(tx, actor.tenantId, email, at));
    errors = errorsOf(address);
    if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });
    if (account === null)
      throw new Error('findOrPrepareRequester: the email conflicted but no account holds it');
  }
  return { userId: account.id, status: account.status };
}
