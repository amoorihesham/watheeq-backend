export const SESSION_COOKIE = 'watheeq_session';

export const sessionCookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  path: '/',
  maxAge: 12 * 60 * 60, // seconds
} as const;
