-- In-app notifications (FR-4.11, FR-6.x) and the emails that concern a request.
--
-- A notification belongs to one person and is read by that person only (D4, phase 2).
-- It holds the event and a link to the request, never request content: the reference shown in
-- the list is read from the request when the list is read.

-- The contract's whole vocabulary, so each later phase only writes rows, never alters the type.
CREATE TYPE notification_kind AS ENUM (
  'assigned',
  'sla_at_risk',
  'sla_breached',
  'sla_breached_escalated',
  'notice_at_risk',
  'notice_breached',
  'work_reassigned_to_gc',
  'role_granted_by_other',
  'gc_replaced'
);

CREATE TABLE notifications (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT uuidv7(),
  user_id uuid NOT NULL,
  kind notification_kind NOT NULL,
  request_id uuid,
  created_at timestamptz NOT NULL,
  read_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES requests (tenant_id, id),
  -- A clock or assignment event is always about one request; only the role and staffing events
  -- may stand alone.
  CONSTRAINT notifications_request_needed CHECK (
    request_id IS NOT NULL
    OR kind IN ('work_reassigned_to_gc', 'role_granted_by_other', 'gc_replaced')
  ),
  CONSTRAINT notifications_read_after_created CHECK (read_at IS NULL OR read_at >= created_at)
);

-- The person's own list, newest first, and the unread count beside it.
CREATE INDEX notifications_owner_newest ON notifications (tenant_id, user_id, created_at DESC, id DESC);
CREATE INDEX notifications_owner_unread ON notifications (tenant_id, user_id) WHERE read_at IS NULL;

-- Emails about a request: accepted and rejected go to its requester (D2: no handler name, NFR-2).
-- reset_password is an account email, like verify_email.
ALTER TYPE email_template ADD VALUE 'request_accepted';
ALTER TYPE email_template ADD VALUE 'request_rejected';
ALTER TYPE email_template ADD VALUE 'reset_password';

-- The request an email is about. The sweep reads its reference when it sends, as it reads the
-- address, so the outbox row itself never holds anything about the request.
ALTER TABLE outbox_emails
  ADD COLUMN request_id uuid,
  ADD FOREIGN KEY (tenant_id, request_id) REFERENCES requests (tenant_id, id),
  -- Compared as text: a value added by ALTER TYPE above cannot be used as an enum in the same
  -- transaction, and this migration runs in one.
  ADD CONSTRAINT outbox_emails_request_matches_template
    CHECK ((template::text IN ('request_accepted', 'request_rejected')) = (request_id IS NOT NULL));
