-- Logging a request on someone's behalf (FR-7.3, phase 5).
--
-- invitations: the live invite of a prepared account, shaped like email_verifications (0003).
-- The primary key is the user, so one account holds one live invite (Q2): a newer logging replaces
-- the row and an old emailed link stops working. Accepting deletes the row, so a used link and an
-- unknown link look the same. Only the SHA-256 of the token is kept.
CREATE TABLE invitations (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  token_hash bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  CHECK (expires_at > created_at)
);

-- Whether the requester's account was active at the moment of logging (Q4). FR-7.3's report cannot
-- be rebuilt later, since users keeps no activation date. Null exactly when nobody logged it.
ALTER TABLE requests
  ADD COLUMN requester_was_active boolean,
  ADD CONSTRAINT requests_was_active_iff_logged CHECK ((requester_was_active IS NULL) = (logged_by IS NULL));

ALTER TYPE email_template ADD VALUE 'request_logged';
ALTER TYPE notification_kind ADD VALUE 'unassigned';

-- The outbox check now names the fifth request template, as text for the same reason as 0015.
ALTER TABLE outbox_emails
  DROP CONSTRAINT outbox_emails_request_matches_template,
  ADD CONSTRAINT outbox_emails_request_matches_template
    CHECK ((template::text IN ('request_accepted', 'request_rejected', 'request_closed', 'question_asked', 'request_logged')) = (request_id IS NOT NULL));
