/**
 * An IANA name such as `Asia/Riyadh`. `Intl` also takes a bare offset like `+03:00`, which is
 * not a name and has no daylight-saving rules, so it is refused here.
 */
export function isTimeZone(name: string): boolean {
  if (name === '' || /^[+\-\u2212]/.test(name)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The `YYYY-MM-DD` date that an instant falls on in a time zone. */
export function dateIn(timeZone: string, at: Date): string {
  return at.toLocaleDateString('en-CA', { timeZone });
}
