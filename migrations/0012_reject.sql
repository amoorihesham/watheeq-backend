-- What rejecting a request records (FR-4.4).
--
-- The reason is shown to the requester on the request page, never in the email (NFR-2).
-- Rejection is final and happens only in triage, so a rejected request was never accepted.

ALTER TABLE requests
  ADD COLUMN rejection_reason text CHECK (
    rejection_reason = btrim(rejection_reason)
    AND rejection_reason <> ''
    AND length(rejection_reason) <= 2000
  ),
  ADD COLUMN rejected_at timestamptz,
  -- Rejected has a reason and its time; nothing else has either.
  ADD CONSTRAINT requests_rejected_has_reason CHECK (
    (state = 'rejected') = (rejection_reason IS NOT NULL)
    AND (rejection_reason IS NULL) = (rejected_at IS NULL)
  ),
  ADD CONSTRAINT requests_rejected_is_unaccepted CHECK (state <> 'rejected' OR accepted_at IS NULL),
  ADD CONSTRAINT requests_rejected_after_submitted CHECK (rejected_at >= submitted_at);
