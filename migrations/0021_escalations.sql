-- Escalations (FR-6.1 to FR-6.9, phase 6): the receipt that one alert level fired for one request.
--
-- The primary key is the receipt: a second row for the same request and level is refused by the
-- database, so a repeated or doubled sweep pass cannot alert twice (FR-6.5). Only the transaction
-- that inserted the row may write the notification and the email.
CREATE TYPE escalation_level AS ENUM (
  'notice_at_risk',
  'notice_breached',
  'sla_at_risk',
  'sla_breached',
  'sla_breached_escalated'
);

CREATE TABLE escalations (
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  level escalation_level NOT NULL,
  fired_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, request_id, level),
  FOREIGN KEY (tenant_id, request_id) REFERENCES requests (tenant_id, id)
);

ALTER TYPE email_template ADD VALUE 'sla_breached';
ALTER TYPE email_template ADD VALUE 'sla_breached_escalated';
ALTER TYPE email_template ADD VALUE 'notice_breached';

-- The outbox check now names the three escalation templates as request templates, as text for the
-- same reason as 0015 (a value added in this transaction cannot be used until it commits).
ALTER TABLE outbox_emails
  DROP CONSTRAINT outbox_emails_request_matches_template,
  ADD CONSTRAINT outbox_emails_request_matches_template
    CHECK ((template::text IN ('request_accepted', 'request_rejected', 'request_closed', 'question_asked', 'request_logged', 'sla_breached', 'sla_breached_escalated', 'notice_breached')) = (request_id IS NOT NULL));
