-- GC handover (phase 9, T8). A tenant holds at most one outgoing GC (Q4); a handover deletes any
-- earlier grant first, and this index makes a lost race a refusal instead of a second grant.
CREATE UNIQUE INDEX role_grants_one_outgoing_gc_per_tenant ON role_grants (tenant_id) WHERE role = 'outgoing_gc';

-- The new GC is told in-app and by email about an approval inherited from the previous GC (Q3b).
-- It is about one request, so notifications_request_needed already demands a request_id.
-- `gc_replaced` is already a notification_kind since 0010; it only needs its email template.
ALTER TYPE notification_kind ADD VALUE 'approval_inherited';
ALTER TYPE email_template ADD VALUE 'gc_replaced';
ALTER TYPE email_template ADD VALUE 'approval_inherited';

-- The outbox check now names `approval_inherited` as a request template, as text for the same
-- reason as 0015 (a value added in this transaction cannot be used until it commits).
-- `gc_replaced` is about a person, so it keeps a null request_id.
ALTER TABLE outbox_emails
  DROP CONSTRAINT outbox_emails_request_matches_template,
  ADD CONSTRAINT outbox_emails_request_matches_template
    CHECK ((template::text IN ('request_accepted', 'request_rejected', 'request_closed', 'question_asked', 'request_logged', 'sla_breached', 'sla_breached_escalated', 'notice_breached', 'approval_requested', 'approval_inherited')) = (request_id IS NOT NULL));
