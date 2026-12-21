export const OPERATOR_SESSION_COOKIE = 'watheeq_ops_session';

/** Host-only (no `domain`), so the browser never sends it to the tenant API host. */
export const operatorSessionCookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'strict',
  path: '/',
  maxAge: 8 * 60 * 60, // seconds, the total limit; the idle limit is checked on the server
} as const;
