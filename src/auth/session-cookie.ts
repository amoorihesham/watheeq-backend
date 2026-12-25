export const SESSION_COOKIE = 'watheeq_session';

/**
 * The path keeps this cookie off the operator calls under `/op`, which share the origin. It is not a
 * security lock against a script on the page, which can still call `/api` (ADR 0018).
 */
export const sessionCookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  path: '/api',
  maxAge: 12 * 60 * 60, // seconds
} as const;
