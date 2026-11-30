import type { Permission } from '../../core/permissions.ts';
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
 * behalf arrives (phase 5), so the check and the submit cannot disagree.
 * - An account of the tenant can be the requester if it is not deactivated and may submit
 *   requests through a live role (FR-R2: by permission, never by role name); an IT-Admin who is
 *   nothing else cannot.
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
