/**
 * The year a reference number belongs to: the Riyadh calendar year of the submission instant.
 * Decided here from the injected clock, never by the database's clock or the server's zone, so a
 * request submitted at 23:30 on 31 December in Riyadh (20:30 UTC) is still that year's, and one
 * at 00:30 on 1 January Riyadh (21:30 UTC the day before) already belongs to the new year.
 */
export function referenceYear(instant: Date): number {
  const year = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Riyadh', year: 'numeric' })
    .formatToParts(instant)
    .find((part) => part.type === 'year')?.value;
  return Number(year);
}
