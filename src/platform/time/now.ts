/** The single source of the current time; all time-dependent code takes this instead of calling `new Date()`. */
export type Now = () => Date;

export const systemNow: Now = () => new Date();

/** A clock frozen at one instant, for tests and for the dev-only pin. */
export function fixedNow(instant: Date): Now {
  const ms = instant.getTime();
  return () => new Date(ms);
}

/**
 * The clock for a pin from config: the real clock when there is none, a frozen one otherwise.
 * Config has already checked the pin and refused it in production.
 */
export function clockFor(pin: Date | null): Now {
  return pin === null ? systemNow : fixedNow(pin);
}
