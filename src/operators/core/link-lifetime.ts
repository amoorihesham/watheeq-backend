export type OperatorLinkPurpose = 'enrol' | 'relink';

const HOUR_MS = 3_600_000;

/** How long each kind of operator link lives. Sets `expires_at` and the time the email states. */
export const OPERATOR_LINK_LIFETIME_MS: Record<OperatorLinkPurpose, number> = {
  enrol: 7 * 24 * HOUR_MS,
  relink: 24 * HOUR_MS,
};
