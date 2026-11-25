-- Pauses of the SLA clock (FR-5.5 to FR-5.7): a requester pause opened by a question, a court pause
-- opened by the handler of a litigation_case. The engine already counts pauses; this table stores them.
--
-- The rules live in the database, not only in the commands, so two people acting at once cannot both win.
CREATE TYPE clock_pause_kind AS ENUM ('requester', 'court');

CREATE TABLE clock_pauses (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT uuidv7(),
  request_id uuid NOT NULL,
  kind clock_pause_kind NOT NULL,
  started_at timestamptz NOT NULL,
  -- Null while the pause is open.
  ended_at timestamptz,
  -- A calendar date with no time zone (FR-5.7); set only on a court pause.
  next_hearing_date date,
  question_message_id uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES requests (tenant_id, id),
  -- The key includes request_id, so the question must be a message of this same request.
  FOREIGN KEY (tenant_id, request_id, question_message_id) REFERENCES messages (tenant_id, request_id, id),
  -- A court pause has a hearing date and no question; a requester pause has a question and no hearing date.
  CONSTRAINT clock_pauses_court_has_hearing_date_only CHECK (
    kind <> 'court' OR (next_hearing_date IS NOT NULL AND question_message_id IS NULL)
  ),
  CONSTRAINT clock_pauses_requester_has_question_only CHECK (
    kind <> 'requester' OR (question_message_id IS NOT NULL AND next_hearing_date IS NULL)
  ),
  CONSTRAINT clock_pauses_end_not_before_start CHECK (ended_at IS NULL OR ended_at >= started_at)
);

-- One open pause per request (Q1 (a)): at most one row per request where ended_at IS NULL.
CREATE UNIQUE INDEX clock_pauses_one_open_per_request ON clock_pauses (tenant_id, request_id) WHERE ended_at IS NULL;

-- Serves the clock read: one request's pauses in time order.
CREATE INDEX clock_pauses_tenant_id_request_id_started_at ON clock_pauses (tenant_id, request_id, started_at);

ALTER TYPE email_template ADD VALUE 'question_asked';
ALTER TYPE notification_kind ADD VALUE 'question_answered';

-- The outbox check now names the fourth request template, as text for the same reason as 0015.
ALTER TABLE outbox_emails
  DROP CONSTRAINT outbox_emails_request_matches_template,
  ADD CONSTRAINT outbox_emails_request_matches_template
    CHECK ((template::text IN ('request_accepted', 'request_rejected', 'request_closed', 'question_asked')) = (request_id IS NOT NULL));
