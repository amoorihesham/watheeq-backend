/** The single source of the current time; all time-dependent code takes this instead of calling `new Date()`. */
export type Now = () => Date;

export const systemNow: Now = () => new Date();

/** A clock frozen at one instant, for tests and for the dev-only pin. */
export function fixedNow(instant: Date): Now {
  const ms = instant.getTime();
  return () => new Date(ms);
}

// An ISO 8601 instant with an explicit offset, so the pin never depends on the machine's time zone.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Picks the clock from the environment.
 * `WATHEEQ_NOW` pins time outside production; in production it refuses to start,
 * because a pinned clock there would silently corrupt every deadline.
 */
export function nowFromEnv(env: NodeJS.ProcessEnv): Now {
  const pin = env.WATHEEQ_NOW;
  if (pin === undefined || pin === '') return systemNow;
  if (env.NODE_ENV === 'production') {
    throw new Error('WATHEEQ_NOW must not be set when NODE_ENV=production');
  }
  const instant = new Date(pin);
  if (!ISO_INSTANT.test(pin) || Number.isNaN(instant.getTime())) {
    throw new Error(`WATHEEQ_NOW must be an ISO 8601 instant with an offset, got "${pin}"`);
  }
  return fixedNow(instant);
}
