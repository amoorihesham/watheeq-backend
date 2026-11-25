-- A request cannot close before it was accepted (FR-5.x). Work that was accepted was accepted
-- first, so a closed_at earlier than accepted_at is a row some code wrote with a wrong clock.
-- The check passes when either time is null: a request withdrawn in triage was never accepted.
ALTER TABLE requests
  ADD CONSTRAINT requests_closed_after_accepted CHECK (closed_at >= accepted_at);
