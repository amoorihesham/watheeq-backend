-- A file whose request was deleted (phase 9, T15, FR-8.12a) is marked discarded, not just unlinked.
-- A discarded file cannot be linked again, and the clean-up of unlinked uploads removes it at once,
-- without waiting for the 24-hour grace that protects a file still being attached to a new request.
ALTER TABLE attachments ADD COLUMN discarded_at timestamptz;
