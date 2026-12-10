-- SLA policy bounds (phase 7): one working year of days and one month of working hours.
--
-- The API refuses larger numbers (contract 0.16.5), and a stored number past these would make
-- every submit or accept of that service type overflow `integer` (hours * 60, days * 540) or
-- walk the calendar day by day for years. Additive: every stored row is far below the bounds.
ALTER TABLE sla_policies
  ADD CONSTRAINT sla_policies_sla_working_days_max CHECK (sla_working_days <= 260),
  ADD CONSTRAINT sla_policies_notice_working_hours_max CHECK (notice_working_hours <= 240);
