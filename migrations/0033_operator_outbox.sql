-- Operator emails (phase 10): the outbox of 0002, keyed by operator, because outbox_emails is keyed
-- by tenant and user and an operator is neither. Same rules: written in the transaction of the
-- change that causes it, sent by the same sweep, retried with the same limits.
-- The recipient is an operator id; the address is read when the email is sent, so a deactivated
-- operator is never emailed.
CREATE TABLE operator_outbox_emails (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  operator_id uuid NOT NULL REFERENCES operators (id),
  template text NOT NULL CHECK (template IN ('operator_invited', 'operator_relink')),
  -- Path and query on the operator app, such as /enrol?token=...; the sweep adds
  -- OPERATOR_APP_BASE_URL. It holds a single-use token, so it is cleared once sent or given up on.
  link_path text CHECK (link_path LIKE '/%'),
  status outbox_status NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 8),
  next_attempt_at timestamptz NOT NULL,
  -- The transport's error code only: a message could carry the address.
  last_error_code text,
  created_at timestamptz NOT NULL,
  sent_at timestamptz,
  CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
  CHECK (status <> 'pending' OR link_path IS NOT NULL),
  CHECK (status = 'pending' OR link_path IS NULL)
);

CREATE INDEX operator_outbox_emails_due ON operator_outbox_emails (next_attempt_at)
  WHERE status = 'pending';
