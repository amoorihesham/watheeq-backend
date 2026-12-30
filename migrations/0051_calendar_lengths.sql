-- A company may close for as long as it wants (tenant calendar, T15). The limit of 366 days on an
-- entry and on one changed year goes. A one-time entry ends by 2200-12-31, the last date the
-- calendar holds; a yearly one keeps calendar_days_yearly_length. No row changes: a one-time row
-- that ends after 2200, which only a hand-made development row can, stops this file.
--
-- The limit of a changed year depends on the entry's next year, another row, so the commands hold it
-- under the calendar lock, as 0050 says.
ALTER TABLE calendar_days
  DROP CONSTRAINT calendar_days_length,
  ADD CONSTRAINT calendar_days_length CHECK (length_days >= 1),
  ADD CONSTRAINT calendar_days_last_day CHECK (
    repeats <> 'once'
    -- calendar_days_start_date refuses these, and is the reason to give.
    OR start_date > DATE '2200-12-31'
    OR start_date + length_days - 1 <= DATE '2200-12-31'
  );

ALTER TABLE calendar_day_changes
  DROP CONSTRAINT calendar_day_changes_length,
  ADD CONSTRAINT calendar_day_changes_length CHECK (length_days BETWEEN 1 AND 84371);
