-- Tenant setup (phase 7): three account emails for the settings slices.
--
-- They carry no request, so `outbox_emails_request_matches_template` (0021) needs no change: it
-- names the request templates, and every other template must have a null request_id.
-- `notification_kind` is unchanged: `role_granted_by_other` and `work_reassigned_to_gc` exist
-- since 0010, and `notifications_request_needed` already lets them stand without a request.
ALTER TYPE email_template ADD VALUE 'user_invited';
ALTER TYPE email_template ADD VALUE 'role_granted_by_other';
ALTER TYPE email_template ADD VALUE 'work_reassigned_to_gc';
