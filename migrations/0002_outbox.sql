-- Outbox: the emails to send, written in the same transaction as the change that causes them,
-- so "save the change" and "send the email" succeed or fail together (design.md section 3).
-- The sweep loop sends them; this table is the only place an email waits.
--
-- A row holds the event (template) and a link path, never request content (NFR-2).
-- The recipient is a user id: the address and language are read when the email is sent, so a
-- changed address is honoured and an erased person is never emailed (ADR 0005).

CREATE TYPE email_template AS ENUM ('verify_email', 'account_exists');
CREATE TYPE outbox_status AS ENUM ('pending', 'sent', 'failed');

CREATE TABLE outbox_emails (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT uuidv7(),
  user_id uuid NOT NULL,
  template email_template NOT NULL,
  -- Path and query on the frontend, such as /verify-email?token=...; the sweep adds the origin.
  -- It can hold a single-use token, so it is cleared once the email is sent or given up on.
  link_path text CHECK (link_path LIKE '/%'),
  status outbox_status NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 8),
  -- The earliest instant the sweep may try again; every retry moves it forward.
  next_attempt_at timestamptz NOT NULL,
  -- The transport's error code only: a message could carry the address (logs and rows hold IDs).
  last_error_code text,
  created_at timestamptz NOT NULL,
  sent_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
  CHECK (status <> 'pending' OR link_path IS NOT NULL),
  CHECK (status = 'pending' OR link_path IS NULL)
);

-- The sweep's one question: which pending emails are due.
CREATE INDEX outbox_emails_due ON outbox_emails (next_attempt_at) WHERE status = 'pending';
