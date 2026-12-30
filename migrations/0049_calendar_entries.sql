-- A calendar entry is two names, a first date, a length in days, and once or yearly (tenant calendar, T3).
--
-- The built-in rows of existing tenants are replaced by five yearly entries, and a tenant's own days
-- stay as one-time entries with the same first day, last day, and hours. Lost on purpose: a moved or
-- longer Eid, other Ramadan hours, a removed built-in day (it comes back), and any built-in day
-- before the first dates below. No event is written, because no person changed a setting.
--
-- A day of a tenant's own that starts before 1970 or after 2200, or is longer than 366 days, stops
-- this file with nothing changed (`calendar_days_start_date`, `calendar_days_length`).
--
-- This file may run only while no real tenant exists: a real company would lose its edits of the
-- built-in days, and its running deadlines could move.

DELETE FROM calendar_days
 WHERE (kind = 'ramadan' AND label = 'ramadan')
    OR (kind = 'holiday' AND label IN ('eid_al_fitr', 'eid_al_adha', 'founding_day', 'national_day'));

-- A renamed value keeps its rows, and unlike an added one may be used in this transaction.
ALTER TYPE calendar_day_kind RENAME VALUE 'ramadan' TO 'seasonal_hours';

CREATE TYPE built_in_day AS ENUM (
  'ramadan', 'eid_al_fitr', 'eid_al_adha', 'founding_day', 'national_day'
);
CREATE TYPE calendar_day_repeats AS ENUM ('once', 'yearly');

ALTER TABLE calendar_days
  ADD COLUMN built_in built_in_day,
  ADD COLUMN name_ar text,
  ADD COLUMN name_en text,
  ADD COLUMN length_days integer,
  ADD COLUMN repeats calendar_day_repeats;

-- The rows left are the tenant's own. Their English name comes from their old code.
UPDATE calendar_days
   SET repeats = 'once',
       length_days = end_date - start_date + 1,
       name_ar = CASE kind WHEN 'holiday' THEN 'إجازة الشركة' ELSE 'ساعات عمل موسمية' END,
       name_en = CASE
         WHEN label = 'company_day' OR btrim(replace(label, '_', ' ')) = ''
           THEN CASE kind WHEN 'holiday' THEN 'Company holiday' ELSE 'Seasonal hours' END
         ELSE upper(left(btrim(replace(label, '_', ' ')), 1))
           || substr(btrim(replace(label, '_', ' ')), 2)
       END;

-- A name has the rules of a section's name (0025). A tenant with a day longer than 366 days already
-- has failing clocks; the dates are those the list and the commands take.
ALTER TABLE calendar_days
  ALTER COLUMN name_ar SET NOT NULL,
  ALTER COLUMN name_en SET NOT NULL,
  ALTER COLUMN length_days SET NOT NULL,
  ALTER COLUMN repeats SET NOT NULL,
  DROP COLUMN label,
  DROP COLUMN end_date,
  ADD CONSTRAINT calendar_days_built_in_key UNIQUE (tenant_id, built_in),
  ADD CONSTRAINT calendar_days_start_date CHECK (
    start_date BETWEEN DATE '1970-01-01' AND DATE '2200-12-31'
  ),
  ADD CONSTRAINT calendar_days_length CHECK (length_days BETWEEN 1 AND 366),
  -- A yearly period ends before the next one starts; a Hijri year can be 11 days shorter.
  ADD CONSTRAINT calendar_days_yearly_length CHECK (
    repeats <> 'yearly'
    OR length_days <= CASE
      WHEN built_in IN ('ramadan', 'eid_al_fitr', 'eid_al_adha') THEN 353
      ELSE 365
    END
  ),
  ADD CONSTRAINT calendar_days_built_in_kind CHECK (
    built_in IS NULL OR (built_in = 'ramadan') = (kind = 'seasonal_hours')
  ),
  ADD CONSTRAINT calendar_days_names_trimmed CHECK (
    name_ar = btrim(name_ar) AND name_ar <> '' AND name_en = btrim(name_en) AND name_en <> ''
  ),
  ADD CONSTRAINT calendar_days_names_length CHECK (
    char_length(name_ar) <= 100 AND char_length(name_en) <= 100
  ),
  ADD CONSTRAINT calendar_days_names_no_control_characters CHECK (
    name_ar !~ '[\u0000-\u001f\u007f-\u009f  ‪-‮⁦-⁩]' AND name_en !~ '[\u0000-\u001f\u007f-\u009f  ‪-‮⁦-⁩]'
  );

-- The five yearly entries, with the dates a tenant created in the Hijri year 1448 has.
INSERT INTO calendar_days
  (tenant_id, kind, built_in, name_ar, name_en, start_date, length_days, repeats,
   hours_start, hours_end)
SELECT w.tenant_id, e.kind::calendar_day_kind, e.built_in::built_in_day, e.name_ar, e.name_en,
       e.start_date::date, e.length_days, 'yearly', e.hours_start, e.hours_end
  FROM working_calendars w
 CROSS JOIN (
   VALUES
     ('holiday', 'national_day', 'اليوم الوطني', 'National Day', '2026-09-23', 1, NULL, NULL),
     ('seasonal_hours', 'ramadan', 'رمضان', 'Ramadan', '2027-02-08', 30, '10:00', '16:00'),
     ('holiday', 'founding_day', 'يوم التأسيس', 'Founding Day', '2027-02-22', 1, NULL, NULL),
     ('holiday', 'eid_al_fitr', 'عيد الفطر', 'Eid al-Fitr', '2027-03-09', 4, NULL, NULL),
     ('holiday', 'eid_al_adha', 'عيد الأضحى', 'Eid al-Adha', '2027-05-16', 4, NULL, NULL)
 ) AS e (kind, built_in, name_ar, name_en, start_date, length_days, hours_start, hours_end);
