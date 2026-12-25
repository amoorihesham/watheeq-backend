export const OPERATOR_SESSION_COOKIE = 'watheeq_ops_session';

/**
 * Host-only (no `domain`). The path keeps this cookie off the tenant calls under `/api`, which share
 * the origin. It is not a security lock against a script on the page, which can still call `/op`
 * (ADR 0018).
 */
export const operatorSessionCookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'strict',
  path: '/op',
  maxAge: 8 * 60 * 60, // seconds, the total limit; the idle limit is checked on the server
} as const;
