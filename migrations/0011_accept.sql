-- What accepting a request records (FR-4.6, FR-1.5).
--
-- accepted_at starts the SLA clock. sla_minutes is the SLA duration copied from the policy at
-- that moment, so a later policy change never moves this request's deadline, as notice_minutes
-- does for the notice clock.

ALTER TABLE requests
  ADD COLUMN accepted_at timestamptz,
  ADD COLUMN sla_minutes integer CHECK (sla_minutes > 0),
  -- Accepting sets the handler, the instant, and the duration together; a later reassignment
  -- changes the handler only, so the three are always all set or all unset.
  ADD CONSTRAINT requests_accept_all_or_none CHECK (
    (handler_id IS NULL) = (accepted_at IS NULL)
    AND (accepted_at IS NULL) = (sla_minutes IS NULL)
  ),
  -- An open request has been accepted; one waiting for triage has not.
  ADD CONSTRAINT requests_open_is_accepted CHECK (state <> 'open' OR accepted_at IS NOT NULL),
  ADD CONSTRAINT requests_triage_is_unaccepted CHECK (state <> 'waiting_triage' OR accepted_at IS NULL),
  ADD CONSTRAINT requests_accepted_after_submitted CHECK (accepted_at >= submitted_at);
