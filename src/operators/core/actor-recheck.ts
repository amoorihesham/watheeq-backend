import { toOperatorRole } from '../../core/operator-actor.ts';
import {
  OPERATOR_ROLE_PERMISSIONS,
  type OperatorPermission,
} from '../../core/operator-permissions.ts';
import { Refusal } from '../../core/refusal.ts';

/**
 * Judges the acting operator on the row the command locked, since the session hook read it before
 * the command waited for its locks. The answer is the one a fresh request would get: an operator
 * who is no longer `active` has no session (401), one who is `active` but no longer an Owner is
 * refused the action (403).
 */
export function requireActorStillOwner(actor: { role: string; status: string } | null): void {
  if (actor?.status !== 'active') throw new Refusal('unauthenticated', 'unauthenticated');
  if (actor.role !== 'owner') throw new Refusal('forbidden', 'forbidden');
}

/**
 * The same judgement for a permission that more than one role holds: a caller no longer `active`
 * is 401, one whose role no longer holds the permission is 403.
 */
export function requireActorStillPermitted(
  actor: { role: string; status: string } | null,
  permission: OperatorPermission,
): void {
  if (actor?.status !== 'active') throw new Refusal('unauthenticated', 'unauthenticated');
  if (!OPERATOR_ROLE_PERMISSIONS[toOperatorRole(actor.role)].includes(permission)) {
    throw new Refusal('forbidden', 'forbidden');
  }
}
