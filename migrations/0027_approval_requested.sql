-- The approver is told when a request moves into Approval (phase 8, Q4): in-app and by email.
-- It is about one request, so notifications_request_needed already demands a request_id.
ALTER TYPE notification_kind ADD VALUE 'approval_requested';
ALTER TYPE email_template ADD VALUE 'approval_requested';

-- The outbox check now names the template as a request template, as text for the same reason as
-- 0015 (a value added in this transaction cannot be used until it commits).
ALTER TABLE outbox_emails
  DROP CONSTRAINT outbox_emails_request_matches_template,
  ADD CONSTRAINT outbox_emails_request_matches_template
    CHECK ((template::text IN ('request_accepted', 'request_rejected', 'request_closed', 'question_asked', 'request_logged', 'sla_breached', 'sla_breached_escalated', 'notice_breached', 'approval_requested')) = (request_id IS NOT NULL));
