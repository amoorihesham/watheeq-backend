-- The GC moves a request to another requester (phase 9, T14, FR-8.8). The new requester is told
-- in-app and by email. It is about one request, so notifications_request_needed already demands a
-- request_id.
ALTER TYPE notification_kind ADD VALUE 'requester_changed';
ALTER TYPE email_template ADD VALUE 'requester_changed';

-- The outbox check now names `requester_changed` as a request template, as text for the same
-- reason as 0015 (a value added in this transaction cannot be used until it commits).
ALTER TABLE outbox_emails
  DROP CONSTRAINT outbox_emails_request_matches_template,
  ADD CONSTRAINT outbox_emails_request_matches_template
    CHECK ((template::text IN ('request_accepted', 'request_rejected', 'request_closed', 'question_asked', 'request_logged', 'sla_breached', 'sla_breached_escalated', 'notice_breached', 'approval_requested', 'approval_inherited', 'requester_changed')) = (request_id IS NOT NULL));
