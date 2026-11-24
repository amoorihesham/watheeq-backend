-- What closing a request records (FR-5.x, FR-2.10), and the two vocabulary additions phase 3 needs.
--
-- A request closes as completed (approved, or closed by its handler) or withdrawn (by its
-- requester). Closing is final, so the rules below keep a closed row and an open row from ever
-- being confused, whatever code writes them.

CREATE TYPE request_outcome AS ENUM ('completed', 'withdrawn');

ALTER TABLE requests
  ADD COLUMN closed_at timestamptz,
  ADD COLUMN outcome request_outcome,
  -- A closed request has its time and its outcome; nothing else has either.
  ADD CONSTRAINT requests_closed_has_outcome CHECK (
    (state = 'closed') = (closed_at IS NOT NULL)
    AND (closed_at IS NULL) = (outcome IS NULL)
  ),
  -- "Closed" is both a state and the last stage, and the two always agree.
  ADD CONSTRAINT requests_closed_stage CHECK ((stage_key = 'closed') = (state = 'closed')),
  -- Only work that was accepted can be completed; a request withdrawn in triage was never accepted.
  ADD CONSTRAINT requests_completed_was_accepted CHECK (outcome IS DISTINCT FROM 'completed' OR accepted_at IS NOT NULL),
  ADD CONSTRAINT requests_closed_after_submitted CHECK (closed_at >= submitted_at);

-- The handler is told in-app when the GC sends their request back from Approval; no email.
-- It is about one request, so notifications_request_needed already demands a request_id.
ALTER TYPE notification_kind ADD VALUE 'request_sent_back';

-- Approving or closing emails the requester that the request is closed (reference and event only).
ALTER TYPE email_template ADD VALUE 'request_closed';

-- The outbox check now names the third request template. Compared as text, as in 0010, because
-- a value added by ALTER TYPE above cannot be used as an enum in the same transaction.
ALTER TABLE outbox_emails
  DROP CONSTRAINT outbox_emails_request_matches_template,
  ADD CONSTRAINT outbox_emails_request_matches_template
    CHECK ((template::text IN ('request_accepted', 'request_rejected', 'request_closed')) = (request_id IS NOT NULL));
