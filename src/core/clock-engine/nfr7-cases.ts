/**
 * NFR-7 expected deadlines: the answer key the clock engine (T6, T7) must match to the minute.
 * Every expected deadline was counted by hand, independently of the engine code.
 * Keep every time a literal: computing one here would make the key agree with the code by construction.
 *
 * Rules the cases follow:
 * 1. Time zone Asia/Riyadh (+03:00, no daylight saving). Work week Sunday to Thursday; Friday and
 *    Saturday are off.
 * 2. Working hours 08:00 to 17:00. Inside the Ramadan date range they are 10:00 to 16:00.
 * 3. A holiday is a whole day off.
 * 4. One working day is 540 working minutes (the normal 9-hour day), also in Ramadan, so Ramadan
 *    never shortens real working time (FR-1.7). Notice hours are 60 minutes each.
 * 5. A clock started outside working hours starts counting at the next working minute.
 * 6. A deadline that uses the last working minute of a day is that day's closing time (17:00, or
 *    16:00 in Ramadan), never the next working day's opening.
 * 7. Paused time does not count. A pause outside working hours changes nothing.
 * 8. The engine reads the current calendar only, so a holiday added while a request runs is the
 *    same request counted against a calendar that has the holiday (FR-1.6).
 * 9. A yearly entry comes back every year from its first date's year on, never earlier.
 * 10. One winner per day: a holiday, then Ramadan hours, then other seasonal hours, then normal.
 * 11. Ramadan and the two Eids repeat by the Hijri calendar, everything else by the Gregorian.
 *
 * Scope: every pause here is closed. While a pause is open there is no deadline; that is T7's status.
 * `holidays` and `ramadan` are written out in full, not computed from Umm al-Qura, so those cases do
 * not depend on Intl. An entry of `entries` gives only its first date: the engine works out its later
 * years, through Intl for Ramadan and the Eids, so there only the expected deadlines are independent.
 */

export type Calendar = {
  /** Whole days off, as `YYYY-MM-DD` in Riyadh. */
  holidays: readonly string[];
  /** Inclusive Ramadan date range, as `YYYY-MM-DD` in Riyadh. */
  ramadan: readonly { from: string; to: string }[];
  /** Entries with a length that may repeat, counted besides `holidays` and `ramadan`. */
  entries?: readonly Entry[];
};

export type Entry = {
  builtIn: 'ramadan' | 'eid_al_fitr' | 'eid_al_adha' | 'founding_day' | 'national_day' | null;
  startDate: string;
  lengthDays: number;
  repeats: 'once' | 'yearly';
  changedYears: readonly { repeatYear: number; startDate: string; lengthDays: number }[];
} & ({ kind: 'holiday' } | { kind: 'seasonal_hours'; hours: { start: string; end: string } });

export type Pause = { from: string; to: string };

export type DeadlineCase = {
  id: string;
  covers: string;
  start: string;
  durationMinutes: number;
  calendar: Calendar;
  pauses: readonly Pause[];
  expectedDeadline: string;
  /** For a case with `entries`: opening and closing time of the day its deadline falls on. */
  deadlineDayHours?: { open: string; close: string };
};

/** The FR-1.2 calendar for 2026, with Ramadan 1447 and both Eids at their Umm al-Qura dates. */
export const calendar2026: Calendar = {
  holidays: [
    '2026-02-22', // Founding Day (inside Ramadan in 2026)
    '2026-03-20', // Eid al-Fitr, 1 to 4 Shawwal 1447
    '2026-03-21',
    '2026-03-22',
    '2026-03-23',
    '2026-05-27', // Eid al-Adha, 10 to 13 Dhu al-Hijjah 1447
    '2026-05-28',
    '2026-05-29',
    '2026-05-30',
    '2026-09-23', // National Day
  ],
  ramadan: [{ from: '2026-02-18', to: '2026-03-19' }],
};

const HOUR = 60;
const DAY = 540;

const holiday = (builtIn: Entry['builtIn'], startDate: string, lengthDays: number): Entry => ({
  kind: 'holiday',
  builtIn,
  startDate,
  lengthDays,
  repeats: 'yearly',
  changedYears: [],
});
const national = holiday('national_day', '2026-09-23', 1);
const founding = holiday('founding_day', '2027-02-22', 1);
const newYear = holiday(null, '2026-12-30', 4);
const leap = holiday(null, '2028-02-29', 1);
const january = holiday(null, '2026-01-03', 1);
const eid = holiday('eid_al_fitr', '2027-03-09', 4);
const movedEid: Entry = {
  ...eid,
  changedYears: [{ repeatYear: 1448, startDate: '2027-03-10', lengthDays: 4 }],
};
const ramadan: Entry = {
  kind: 'seasonal_hours',
  builtIn: 'ramadan',
  startDate: '2027-02-08',
  lengthDays: 30,
  repeats: 'yearly',
  changedYears: [],
  hours: { start: '10:00', end: '16:00' },
};
const summer: Entry = {
  kind: 'seasonal_hours',
  builtIn: null,
  startDate: '2027-07-01',
  lengthDays: 62,
  repeats: 'once',
  changedYears: [],
  hours: { start: '07:00', end: '14:00' },
};
const winter: Entry = {
  kind: 'seasonal_hours',
  builtIn: null,
  startDate: '2026-11-01',
  lengthDays: 120,
  repeats: 'yearly',
  changedYears: [],
  hours: { start: '09:00', end: '15:00' },
};

/** A closure of the company: one holiday, once. */
const closed = (startDate: string, lengthDays: number): Entry => ({
  kind: 'holiday',
  builtIn: null,
  startDate,
  lengthDays,
  repeats: 'once',
  changedYears: [],
});

/** A calendar that holds only the named entries. */
const only = (...entries: Entry[]): Calendar => ({ holidays: [], ramadan: [], entries });

const normalDay = { open: '08:00', close: '17:00' };

export const nfr7Cases: readonly DeadlineCase[] = [
  // --- Normal weeks ---
  {
    id: 'Q1',
    covers: 'fits in the same day (the phase 1 demo: urgent notice of 2 hours)',
    start: '2026-11-08T10:00+03:00',
    durationMinutes: 2 * HOUR,
    calendar: calendar2026,
    pauses: [],
    // Sun 10:00-12:00 = 2h, done
    expectedDeadline: '2026-11-08T12:00+03:00',
  },
  {
    id: 'Q2',
    covers: 'crosses closing into the next day',
    start: '2026-11-08T16:00+03:00',
    durationMinutes: 2 * HOUR,
    calendar: calendar2026,
    pauses: [],
    // Sun 16:00-17:00 = 1h, carry 1; Mon 08:00-09:00 = 1h
    expectedDeadline: '2026-11-09T09:00+03:00',
  },
  {
    id: 'Q3',
    covers: 'runs out exactly at closing: 17:00 the same day, not 08:00 next day',
    start: '2026-11-08T15:00+03:00',
    durationMinutes: 2 * HOUR,
    calendar: calendar2026,
    pauses: [],
    // Sun 15:00-17:00 = 2h, done at closing
    expectedDeadline: '2026-11-08T17:00+03:00',
  },
  {
    id: 'Q4',
    covers: 'Thursday late afternoon across the weekend',
    start: '2026-11-12T16:00+03:00',
    durationMinutes: 2 * HOUR,
    calendar: calendar2026,
    pauses: [],
    // Thu 16:00-17:00 = 1h, carry 1; Fri, Sat weekend; Sun 08:00-09:00 = 1h
    expectedDeadline: '2026-11-15T09:00+03:00',
  },
  {
    id: 'Q5',
    covers: 'starts on a Friday',
    start: '2026-11-13T11:00+03:00',
    durationMinutes: 2 * HOUR,
    calendar: calendar2026,
    pauses: [],
    // Fri, Sat weekend; counting starts Sun 08:00; Sun 08:00-10:00 = 2h
    expectedDeadline: '2026-11-15T10:00+03:00',
  },
  {
    id: 'Q6',
    covers: 'starts on a Saturday night',
    start: '2026-11-14T20:00+03:00',
    durationMinutes: 2 * HOUR,
    calendar: calendar2026,
    pauses: [],
    // Sat weekend; counting starts Sun 08:00; Sun 08:00-10:00 = 2h
    expectedDeadline: '2026-11-15T10:00+03:00',
  },
  {
    id: 'Q7',
    covers: 'starts before opening on a working day',
    start: '2026-11-15T06:30+03:00',
    durationMinutes: 2 * HOUR,
    calendar: calendar2026,
    pauses: [],
    // counting starts Sun 08:00; Sun 08:00-10:00 = 2h
    expectedDeadline: '2026-11-15T10:00+03:00',
  },
  {
    id: 'Q8',
    covers: 'starts exactly at closing',
    start: '2026-11-16T17:00+03:00',
    durationMinutes: 2 * HOUR,
    calendar: calendar2026,
    pauses: [],
    // Mon 0h left, carry 2; Tue 08:00-10:00 = 2h
    expectedDeadline: '2026-11-17T10:00+03:00',
  },
  {
    id: 'Q9',
    covers: 'starts after closing and fills the next day exactly',
    start: '2026-11-16T17:30+03:00',
    durationMinutes: 1 * DAY,
    calendar: calendar2026,
    pauses: [],
    // counting starts Tue 08:00; Tue 08:00-17:00 = 9h, done at closing
    expectedDeadline: '2026-11-17T17:00+03:00',
  },
  {
    id: 'Q10',
    covers: 'normal contract_review SLA of 5 days across a weekend',
    start: '2026-11-08T10:00+03:00',
    durationMinutes: 5 * DAY,
    calendar: calendar2026,
    pauses: [],
    // need 45h; Sun 7 (38), Mon 9 (29), Tue 9 (20), Wed 9 (11), Thu 9 (2); Fri, Sat weekend;
    // Sun 08:00-10:00 = 2h
    expectedDeadline: '2026-11-15T10:00+03:00',
  },

  // --- Holidays ---
  {
    id: 'Q11',
    covers: 'National Day the next day',
    start: '2026-09-22T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: calendar2026,
    pauses: [],
    // Tue 14:00-17:00 = 3h, carry 6; Wed 23 Sep National Day; Thu 08:00-14:00 = 6h
    expectedDeadline: '2026-09-24T14:00+03:00',
  },
  {
    id: 'Q12',
    covers: 'finishes the day before National Day, which must not move it',
    start: '2026-09-17T12:00+03:00',
    durationMinutes: 3 * DAY,
    calendar: calendar2026,
    pauses: [],
    // need 27h; Thu 12:00-17:00 = 5 (22); Fri, Sat weekend; Sun 9 (13), Mon 9 (4);
    // Tue 08:00-12:00 = 4h
    expectedDeadline: '2026-09-22T12:00+03:00',
  },

  // --- Ramadan and Eid ---
  {
    id: 'Q13',
    covers: 'entering Ramadan, finishing at Ramadan closing',
    start: '2026-02-17T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: calendar2026,
    pauses: [],
    // Tue (normal) 14:00-17:00 = 3h, carry 6; Wed (Ramadan) 10:00-16:00 = 6h, done at closing
    expectedDeadline: '2026-02-18T16:00+03:00',
  },
  {
    id: 'Q14',
    covers: 'Founding Day inside Ramadan, plus a weekend',
    start: '2026-02-19T12:00+03:00',
    durationMinutes: 2 * DAY,
    calendar: calendar2026,
    pauses: [],
    // need 18h; Thu (Ramadan) 12:00-16:00 = 4 (14); Fri, Sat weekend; Sun 22 Feb Founding Day;
    // Mon 6 (8), Tue 6 (2); Wed 10:00-12:00 = 2h
    expectedDeadline: '2026-02-25T12:00+03:00',
  },
  {
    id: 'Q15',
    covers: 'notice inside Ramadan crossing Ramadan closing',
    start: '2026-03-04T15:00+03:00',
    durationMinutes: 2 * HOUR,
    calendar: calendar2026,
    pauses: [],
    // Wed (Ramadan) 15:00-16:00 = 1h, carry 1; Thu (Ramadan) 10:00-11:00 = 1h
    expectedDeadline: '2026-03-05T11:00+03:00',
  },
  {
    id: 'Q16',
    covers: 'leaving Ramadan into Eid al-Fitr, back to normal hours',
    start: '2026-03-18T12:00+03:00',
    durationMinutes: 2 * DAY,
    calendar: calendar2026,
    pauses: [],
    // need 18h; Wed (Ramadan) 12:00-16:00 = 4 (14); Thu (Ramadan) 6 (8); Fri to Mon Eid;
    // Tue (normal) 08:00-16:00 = 8h
    expectedDeadline: '2026-03-24T16:00+03:00',
  },
  {
    id: 'Q17',
    covers: 'urgent legal_opinion of 4 days through Ramadan end, Eid, and normal hours',
    start: '2026-03-16T10:00+03:00',
    durationMinutes: 4 * DAY,
    calendar: calendar2026,
    pauses: [],
    // need 36h; Mon, Tue, Wed, Thu (Ramadan) 6 each (12); Fri to Mon Eid; Tue (normal) 9 (3);
    // Wed 08:00-11:00 = 3h
    expectedDeadline: '2026-03-25T11:00+03:00',
  },
  {
    id: 'Q18',
    covers: 'Eid al-Adha running into the weekend',
    start: '2026-05-26T13:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: calendar2026,
    pauses: [],
    // Tue 13:00-17:00 = 4h, carry 5; Wed to Sat Eid al-Adha; Sun 08:00-13:00 = 5h
    expectedDeadline: '2026-05-31T13:00+03:00',
  },

  // --- Pauses ---
  {
    id: 'Q19',
    covers: 'pause across a weekend, resuming mid-morning',
    start: '2026-11-11T14:00+03:00',
    durationMinutes: 2 * DAY,
    calendar: calendar2026,
    pauses: [{ from: '2026-11-12T16:00+03:00', to: '2026-11-15T09:30+03:00' }],
    // need 18h; Wed 14:00-17:00 = 3 (15); Thu 08:00-16:00 = 8, paused 16:00-17:00 (7);
    // Fri, Sat weekend; Sun paused until 09:30, 09:30-16:30 = 7h
    expectedDeadline: '2026-11-15T16:30+03:00',
  },
  {
    id: 'Q20',
    covers: 'pause entirely outside working hours changes nothing',
    start: '2026-11-08T16:00+03:00',
    durationMinutes: 2 * HOUR,
    calendar: calendar2026,
    pauses: [{ from: '2026-11-08T18:00+03:00', to: '2026-11-09T07:00+03:00' }],
    // Sun 16:00-17:00 = 1h, carry 1; pause holds no working minutes; Mon 08:00-09:00 = 1h
    expectedDeadline: '2026-11-09T09:00+03:00',
  },
  {
    id: 'Q21',
    covers: 'two pauses, the second running overnight',
    start: '2026-11-08T09:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: calendar2026,
    pauses: [
      { from: '2026-11-08T10:00+03:00', to: '2026-11-08T11:00+03:00' },
      { from: '2026-11-08T14:00+03:00', to: '2026-11-09T09:00+03:00' },
    ],
    // need 9h; Sun 09:00-10:00 = 1, paused, 11:00-14:00 = 3, paused (5); Mon paused until 09:00,
    // 09:00-14:00 = 5h
    expectedDeadline: '2026-11-09T14:00+03:00',
  },
  {
    id: 'Q22',
    covers: 'pause running into Ramadan, then Founding Day',
    start: '2026-02-17T10:00+03:00',
    durationMinutes: 2 * DAY,
    calendar: calendar2026,
    pauses: [{ from: '2026-02-17T15:00+03:00', to: '2026-02-18T12:00+03:00' }],
    // need 18h; Tue (normal) 10:00-15:00 = 5, paused (13); Wed (Ramadan) paused until 12:00,
    // 12:00-16:00 = 4 (9); Thu (Ramadan) 6 (3); Fri, Sat weekend; Sun 22 Feb Founding Day;
    // Mon (Ramadan) 10:00-13:00 = 3h
    expectedDeadline: '2026-02-23T13:00+03:00',
  },
  {
    id: 'Q25',
    covers: 'question asked before Eid al-Adha and answered after it',
    start: '2026-05-25T10:00+03:00',
    durationMinutes: 2 * DAY,
    calendar: calendar2026,
    pauses: [{ from: '2026-05-26T11:00+03:00', to: '2026-05-31T09:30+03:00' }],
    // Worked by hand. Duration 2 days = 1080 min. Eid al-Adha is Wed 27 to Sat 30 May; the rest is
    // normal hours (08:00-17:00), none of it Ramadan.
    //
    //  day          window       counted before pause  paused   left after
    //  Mon 25 May   10:00-17:00  420 (start 10:00)     0        660
    //  Tue 26 May   08:00-17:00  180 (08:00-11:00)     360      480   <- asked 11:00; 11:00-17:00 paused
    //  Wed 27 May   Eid          0                     0        480
    //  Thu 28 May   Eid          0                     0        480
    //  Fri 29 May   Eid+weekend  0                     0        480
    //  Sat 30 May   Eid+weekend  0                     0        480
    //  Sun 31 May   08:00-17:00  0                     90       480   <- answered 09:30; 08:00-09:30 paused
    //               09:30-17:00  450 counted after the pause           30 left
    //  Mon 1 Jun    08:00-17:00  30 (08:00-08:30)                      0     <- deadline
    //
    // Check: 420 + 180 + 450 + 30 = 1080. Paused working minutes: 360 + 90 = 450; the 4 Eid days
    // add nothing because they hold no working minutes, paused or not.
    expectedDeadline: '2026-06-01T08:30+03:00',
  },
  {
    id: 'Q26',
    covers: 'pause starting in Ramadan hours and ending on a normal day, inside normal hours only',
    start: '2026-03-18T11:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: calendar2026,
    pauses: [{ from: '2026-03-19T12:00+03:00', to: '2026-03-24T09:00+03:00' }],
    // Worked by hand. Duration 1 day = 540 min. Ramadan ends Thu 19 Mar (hours 10:00-16:00); Eid
    // al-Fitr is Fri 20 to Mon 23 Mar; Tue 24 Mar is a normal day (08:00-17:00). The answer at
    // 09:00 is before Ramadan opening (10:00) but inside normal hours, so it must count as a
    // normal-day minute: an engine that kept the Ramadan window would restart at 10:00.
    //
    //  day          window       counted before pause  paused   left after
    //  Wed 18 Mar   10:00-16:00  300 (11:00-16:00)     0        240
    //  Thu 19 Mar   10:00-16:00  120 (10:00-12:00)     240      120   <- asked 12:00; 12:00-16:00 paused
    //  Fri 20 Mar   Eid          0                     0        120
    //  Sat 21 Mar   Eid          0                     0        120
    //  Sun 22 Mar   Eid          0                     0        120
    //  Mon 23 Mar   Eid          0                     0        120
    //  Tue 24 Mar   08:00-17:00  0                     60       120   <- answered 09:00; 08:00-09:00 paused
    //               09:00-11:00  120 counted after the pause           0     <- deadline
    //
    // Check: 300 + 120 + 120 = 540. Paused working minutes: 240 + 60 = 300.
    expectedDeadline: '2026-03-24T11:00+03:00',
  },

  // --- A holiday added while the request runs ---
  {
    id: 'Q23',
    covers: 'normal contract_review of 3 days, before a holiday is added',
    start: '2026-12-06T10:00+03:00',
    durationMinutes: 3 * DAY,
    calendar: calendar2026,
    pauses: [],
    // need 27h; Sun 10:00-17:00 = 7 (20), Mon 9 (11), Tue 9 (2); Wed 08:00-10:00 = 2h
    expectedDeadline: '2026-12-09T10:00+03:00',
  },
  {
    id: 'Q24',
    covers: 'Q23 after the admin adds a holiday on Tue 8 Dec: one working day later',
    start: '2026-12-06T10:00+03:00',
    durationMinutes: 3 * DAY,
    calendar: { ...calendar2026, holidays: [...calendar2026.holidays, '2026-12-08'] },
    pauses: [],
    // need 27h; Sun 7 (20), Mon 9 (11); Tue added holiday; Wed 9 (2); Thu 08:00-10:00 = 2h
    expectedDeadline: '2026-12-10T10:00+03:00',
  },

  // --- Entries with a length, once or yearly ---
  {
    id: 'Q27',
    covers: 'the second year of a yearly holiday counts',
    start: '2027-09-22T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(national),
    pauses: [],
    // need 9h; Wed 14:00-17:00 = 3h (6); Thu 23 Sep holiday; Fri, Sat weekend; Sun 08:00-14:00 = 6h
    expectedDeadline: '2027-09-26T14:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q28',
    covers: 'the year before the first does not count',
    start: '2026-02-19T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(founding),
    pauses: [],
    // need 9h; Thu 14:00-17:00 = 3h (6); Fri, Sat weekend; Sun 22 Feb 2026 is a normal day, 6h
    expectedDeadline: '2026-02-22T14:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q29',
    covers: 'a yearly holiday across New Year',
    start: '2027-12-29T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(newYear),
    pauses: [],
    // need 9h; Wed 14:00-17:00 = 3h (6); Thu 30 Dec to Sun 2 Jan off; Mon 08:00-14:00 = 6h
    expectedDeadline: '2028-01-03T14:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q30',
    covers: '29 February in a common year is 28 February',
    start: '2029-02-27T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(leap),
    pauses: [],
    // need 9h; Tue 14:00-17:00 = 3h (6); Wed 28 Feb off; Thu 08:00-14:00 = 6h
    expectedDeadline: '2029-03-01T14:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q31',
    covers: '29 February in the next leap year',
    start: '2032-02-26T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(leap),
    pauses: [],
    // need 9h; Thu 14:00-17:00 = 3h (6); Fri, Sat weekend; Sun 29 Feb off; Mon 08:00-14:00 = 6h
    expectedDeadline: '2032-03-01T14:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q32',
    covers: 'an Eid follows the Hijri year',
    start: '2028-02-24T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(eid),
    pauses: [],
    // need 9h; Thu 14:00-17:00 = 3h (6); Fri weekend; Sat 26 to Tue 29 Feb Eid; Wed 08:00-14:00 = 6h
    expectedDeadline: '2028-03-01T14:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q33',
    covers: 'the second Ramadan of 2030',
    start: '2030-12-25T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(ramadan),
    pauses: [],
    // 1 Ramadan 1452 as 26 Dec 2030 rests on Node's Umm al-Qura table, not on a published date.
    // need 9h; Wed 14:00-17:00 = 3h (6); Thu 26 Dec (Ramadan) 10:00-16:00 = 6h, done at closing
    expectedDeadline: '2030-12-26T16:00+03:00',
    deadlineDayHours: { open: '10:00', close: '16:00' },
  },
  {
    id: 'Q34',
    covers: 'a 29-day Ramadan, then Eid',
    start: '2027-03-08T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(ramadan, eid),
    pauses: [],
    // need 9h; Mon (29 Ramadan) 14:00-16:00 = 2h (7); Tue 9 to Fri 12 Eid; Sat weekend;
    // Sun 08:00-15:00 = 7h
    expectedDeadline: '2027-03-14T15:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q35',
    covers: 'the 30th day of Ramadan, without Eid',
    start: '2027-03-08T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(ramadan),
    pauses: [],
    // need 9h; Mon (Ramadan) 14:00-16:00 = 2h (7); Tue, the 30th day, 10:00-16:00 = 6h (1);
    // Wed 08:00-09:00 = 1h
    expectedDeadline: '2027-03-10T09:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q36',
    covers: 'one year of an Eid moved by a day',
    start: '2027-03-08T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(ramadan, movedEid),
    pauses: [],
    // need 9h; Mon (Ramadan) 14:00-16:00 = 2h (7); Tue, the 30th day, 6h (1); Wed 10 to Sat 13 Eid;
    // Sun 08:00-09:00 = 1h
    expectedDeadline: '2027-03-14T09:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q37',
    covers: 'the year after a moved one is not moved',
    start: '2028-02-24T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(movedEid),
    pauses: [],
    // need 9h; Thu 14:00-17:00 = 3h (6); Fri weekend; Sat 26 to Tue 29 Feb Eid; Wed 08:00-14:00 = 6h
    expectedDeadline: '2028-03-01T14:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q38',
    covers: 'entering a season',
    start: '2027-06-30T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(summer),
    pauses: [],
    // need 9h; Wed 14:00-17:00 = 3h (6); Thu (summer) 07:00-13:00 = 6h
    expectedDeadline: '2027-07-01T13:00+03:00',
    deadlineDayHours: { open: '07:00', close: '14:00' },
  },
  {
    id: 'Q39',
    covers: 'wholly inside a season, which never cuts a working day (FR-1.7)',
    start: '2027-07-04T07:00+03:00',
    durationMinutes: 2 * DAY,
    calendar: only(summer),
    pauses: [],
    // need 18h; Sun 07:00-14:00 = 7h (11); Mon 7h (4); Tue 07:00-11:00 = 4h
    expectedDeadline: '2027-07-06T11:00+03:00',
    deadlineDayHours: { open: '07:00', close: '14:00' },
  },
  {
    id: 'Q40',
    covers: 'leaving a season',
    start: '2027-08-31T10:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(summer),
    pauses: [],
    // need 9h; Tue (summer) 10:00-14:00 = 4h (5); Wed (normal) 08:00-13:00 = 5h
    expectedDeadline: '2027-09-01T13:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q41',
    covers: 'a holiday over Ramadan over a season',
    start: '2028-02-21T13:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(winter, ramadan, founding),
    pauses: [],
    // need 9h; Mon (Ramadan) 13:00-16:00 = 3h (6); Tue 22 Feb holiday; Wed (Ramadan) 10:00-16:00 = 6h
    expectedDeadline: '2028-02-23T16:00+03:00',
    deadlineDayHours: { open: '10:00', close: '16:00' },
  },
  {
    id: 'Q42',
    covers: "a season's second year, past New Year",
    start: '2027-12-30T14:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(winter),
    pauses: [],
    // need 9h; Thu 14:00-15:00 = 1h (8); Fri, Sat weekend; Sun 09:00-15:00 = 6h (2);
    // Mon 09:00-11:00 = 2h
    expectedDeadline: '2028-01-03T11:00+03:00',
    deadlineDayHours: { open: '09:00', close: '15:00' },
  },
  {
    id: 'Q43',
    covers: 'a pause across the start of a season',
    start: '2027-06-30T10:00+03:00',
    durationMinutes: 1 * DAY,
    calendar: only(summer),
    pauses: [{ from: '2027-06-30T15:00+03:00', to: '2027-07-01T07:30+03:00' }],
    // need 9h; Wed 10:00-15:00 = 5h (4); paused until Thu 07:30; Thu (summer) 07:30-11:30 = 4h
    expectedDeadline: '2027-07-01T11:30+03:00',
    deadlineDayHours: { open: '07:00', close: '14:00' },
  },
  {
    id: 'Q44',
    covers: 'a holiday early in the next year',
    start: '2027-12-30T14:00+03:00',
    durationMinutes: 2 * DAY,
    calendar: only(january),
    pauses: [],
    // need 18h; Thu 14:00-17:00 = 3h (15); Fri, Sat weekend; Sun 9h (6); Mon 3 Jan off; Tue 08:00-14:00 = 6h
    expectedDeadline: '2028-01-04T14:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q45',
    covers: 'closed for all of one year',
    start: '2026-12-30T10:00+03:00',
    durationMinutes: 3 * DAY,
    calendar: only(closed('2027-01-01', 365)),
    pauses: [],
    // need 27h; Wed 10:00-17:00 = 7h (20); Thu 9h (11); 2027 closed; Sun 2 Jan 2028 9h (2); Mon 2h
    expectedDeadline: '2028-01-03T10:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q46',
    covers: 'closed for all of a leap year',
    start: '2027-12-30T10:00+03:00',
    durationMinutes: 3 * DAY,
    calendar: only(closed('2028-01-01', 366)),
    pauses: [],
    // need 27h; Thu 7h (20); 2028 closed; Mon 1 Jan 2029 9h (11); Tue 9h (2); Wed 2h
    expectedDeadline: '2029-01-03T10:00+03:00',
    deadlineDayHours: normalDay,
  },
  {
    id: 'Q47',
    covers: 'closed for three years',
    start: '2026-12-30T10:00+03:00',
    durationMinutes: 3 * DAY,
    calendar: only(closed('2027-01-01', 1096)),
    pauses: [],
    // need 27h; Wed 7h (20); Thu 9h (11); closed to 31 Dec 2029; Tue 1 Jan 2030 9h (2); Wed 2h
    expectedDeadline: '2030-01-02T10:00+03:00',
    deadlineDayHours: normalDay,
  },
];
