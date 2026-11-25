/**
 * Today's calendar date in Riyadh as `YYYY-MM-DD`, from the injected instant. Decided here, never
 * by the database's clock or the server's zone, so 23:30 UTC on the 8th (02:30 on the 9th in
 * Riyadh) is already the 9th.
 */
export function riyadhToday(at: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/**
 * Is this hearing date already past? Today is allowed (FR-5.7). Both sides are zero-padded
 * `YYYY-MM-DD`, so comparing the text compares the dates; the contract has checked the format.
 */
export function isPastHearingDate(hearingDate: string, at: Date): boolean {
  return hearingDate < riyadhToday(at);
}
