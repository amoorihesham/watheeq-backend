-- Working hours and seasonal hours last at least one hour (FR-1.16, T16). A day of a few minutes
-- makes one clock walk hundreds of thousands of days, on the thread that answers everyone.
--
-- `time_of_day` is text, `HH:MM`: minutes are characters 1 and 2 times 60 plus characters 4 and 5.
-- The older checks "end after start" stay. A holiday has no hours, so its check is null and passes.
-- A stored row that breaks either rule stops this file with nothing changed, and its owner sets
-- longer hours: lengthening them here would move that company's deadlines without anyone choosing.
ALTER TABLE working_calendars
  ADD CONSTRAINT working_calendars_shortest_day CHECK (
    (substr(working_end, 1, 2)::integer * 60 + substr(working_end, 4, 2)::integer)
    - (substr(working_start, 1, 2)::integer * 60 + substr(working_start, 4, 2)::integer) >= 60
  );

ALTER TABLE calendar_days
  ADD CONSTRAINT calendar_days_shortest_hours CHECK (
    (substr(hours_end, 1, 2)::integer * 60 + substr(hours_end, 4, 2)::integer)
    - (substr(hours_start, 1, 2)::integer * 60 + substr(hours_start, 4, 2)::integer) >= 60
  );
