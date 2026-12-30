import type { Permission } from '../../core/permissions.ts';
import type { FieldError } from '../../core/refusal.ts';
import type { ServiceTypeKey } from './service-types.ts';

/** May the caller log requests for someone else, and so check an address first (FR-3.1)? */
export function canLogOnBehalf(permissions: readonly Permission[]): boolean {
  return permissions.includes('request.log_on_behalf');
}

/**
 * May the caller log a request of this service type (FR-2.5, FR-3.3)? Every type but
 * investigation is open to whoever may log on behalf; an investigation is the GC's alone, so it
 * takes `request.triage`. Asked after `canLogOnBehalf`, in the same 403 step of the create.
 */
export function canLogInvestigation(
  permissions: readonly Permission[],
  serviceType: ServiceTypeKey,
): boolean {
  return serviceType !== 'investigation' || permissions.includes('request.triage');
}

/**
 * May the caller log and accept in one step (FR-3.7)? Accepting is triage, so `acceptNow`
 * follows accept's rule: only a holder of `request.triage`.
 */
export function canAcceptNow(permissions: readonly Permission[]): boolean {
  return permissions.includes('request.triage');
}

/**
 * What the system knows about one typed `onBehalfOf.email`, as far as the caller's tenant goes:
 * - `account`: a user of the caller's tenant holds it;
 * - `held_elsewhere`: a user of another tenant holds it (email is unique system-wide, ADR 0003);
 * - `none`: nobody holds it, and `domainRegistered` says whether its domain is one of the
 *   caller's tenant's email domains.
 * An IT-Admin exception (FR-2.2) is an invited account, so it arrives as `account`.
 */
export type OnBehalfAddress =
  | { kind: 'account'; deactivated: boolean; permissions: readonly Permission[] }
  | { kind: 'held_elsewhere' }
  | { kind: 'none'; domainRegistered: boolean };

/**
 * Can a request be logged for this address (FR-3.1, FR-3.4)? The one rule for `onBehalfOf.email`:
 * `GET /requesters/lookup` answers with it, and `POST /requests` applies it when logging on
 * behalf, through `onBehalfErrors`, so the check and the submit cannot disagree.
 * - An account of the tenant can be the requester if it is not deactivated and may submit
 *   requests through a live role (FR-R2: by permission, never by role name); one that is only an
 *   IT-Admin, a Tenant-Admin, or an outgoing GC cannot.
 * - A new address gets a prepared account only on one of the tenant's registered domains.
 * - An address another tenant holds can never be prepared here, since email is unique
 *   system-wide; in the common case its domain is not this tenant's either, so the answer is the
 *   one an unknown address on an unregistered domain gets (NFR-3).
 */
export function canBeLoggedFor(address: OnBehalfAddress): boolean {
  switch (address.kind) {
    case 'account':
      return !address.deactivated && address.permissions.includes('request.submit');
    case 'held_elsewhere':
      return false;
    case 'none':
      return address.domainRegistered;
  }
}

/**
 * The field errors of `POST /requests` for one `onBehalfOf`, empty when the logging may go ahead.
 * It maps the same address facts `canBeLoggedFor` judges to the code the lookup's answer matches:
 * - `{ account: null, canBeLogged: false }` (an unregistered domain, or an address another tenant
 *   holds, NFR-3) is `domain_not_registered`, the same code for both, so the code alone never says
 *   that someone at another tenant holds the address;
 * - an account of the tenant that cannot be logged for is `requester_not_eligible`;
 * - a new address on a registered domain needs a name for its prepared account (`required`); an
 *   existing account keeps its own name, and whatever name was typed is ignored.
 * `canBeLoggedFor` decides, so the two cannot disagree: the errors are never empty where it says
 * false.
 */
export function onBehalfErrors(address: OnBehalfAddress, typedName: string | null): FieldError[] {
  if (!canBeLoggedFor(address)) {
    const code = address.kind === 'account' ? 'requester_not_eligible' : 'domain_not_registered';
    return [{ field: 'onBehalfOf.email', code }];
  }
  if (address.kind === 'none' && (typedName === null || typedName.trim() === '')) {
    return [{ field: 'onBehalfOf.name', code: 'required' }];
  }
  return [];
}
