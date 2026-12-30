-- One year of a yearly calendar entry that has its own start date and length (tenant calendar, T7).
--
-- The key gives one change per year, and the lookup by entry uses it. The foreign key does not
-- cascade, so a delete that forgot the changes fails as a visible defect. That the entry is yearly,
-- that the year is not before its first, and that years keep their order depend on other rows, so
-- the commands hold them under the calendar lock.
CREATE TABLE calendar_day_changes (
  tenant_id uuid NOT NULL,
  calendar_day_id uuid NOT NULL,
  -- The Hijri year for Ramadan and the Eids, the Gregorian year for every other entry.
  repeat_year integer NOT NULL,
  start_date date NOT NULL,
  length_days integer NOT NULL,
  PRIMARY KEY (tenant_id, calendar_day_id, repeat_year),
  CONSTRAINT calendar_day_changes_entry FOREIGN KEY (tenant_id, calendar_day_id)
    REFERENCES calendar_days (tenant_id, id),
  -- 1389 is the Hijri year of 1970-01-01, the first date an entry can have.
  CONSTRAINT calendar_day_changes_repeat_year CHECK (repeat_year BETWEEN 1389 AND 2200),
  CONSTRAINT calendar_day_changes_start_date CHECK (
    start_date BETWEEN DATE '1970-01-01' AND DATE '2200-12-31'
  ),
  CONSTRAINT calendar_day_changes_length CHECK (length_days BETWEEN 1 AND 366)
);
