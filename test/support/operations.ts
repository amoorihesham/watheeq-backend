import { loadContract } from '../../src/platform/contract/contract.ts';

/**
 * Contract operations with no route yet. The list shrinks each phase: building an operation
 * means removing it here, and `test/contract-coverage.test.ts` fails until that is done,
 * because it checks this list against the app's routes in both directions.
 * Everything not listed is "built", and must then have a route, a route test that validates its
 * response, and a cross-tenant case in `test/tenant-isolation.test.ts`.
 */
export const NOT_BUILT: ReadonlySet<string> = new Set([
  'acceptInvite',
  'requestPasswordReset',
  'confirmPasswordReset',
  'deleteRequest',
  'getRequestHistory',
  'acceptRequest',
  'rejectRequest',
  'editRequestInTriage',
  'reassignRequest',
  'moveRequestStage',
  'approveRequest',
  'sendBackRequest',
  'closeRequest',
  'withdrawRequest',
  'startCourtWait',
  'endCourtWait',
  'changeRequester',
  'listMessages',
  'postMessage',
  'downloadAttachment',
  'listNotifications',
  'markNotificationRead',
  'getOversight',
  'listEmailDomains',
  'addEmailDomain',
  'removeEmailDomain',
  'getCalendar',
  'updateCalendar',
  'listCalendarDays',
  'addCalendarDay',
  'updateCalendarDay',
  'removeCalendarDay',
  'listSlaPolicies',
  'updateSlaPolicy',
  'listSections',
  'createSection',
  'updateSection',
  'deleteSection',
  'listUsers',
  'inviteUser',
  'getUser',
  'deactivateUser',
  'reactivateUser',
  'grantRole',
  'removeRole',
  'appointGc',
  'endOutgoingGc',
  'listAuditEvents',
  'listErasureRequests',
  'decideErasureRequest',
]);

/** Every contract operation that is not on the not-built list, in the contract's order. */
export function builtOperations(): string[] {
  return loadContract().operationIds.filter((id) => !NOT_BUILT.has(id));
}
