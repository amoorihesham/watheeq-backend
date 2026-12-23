-- Customer contact emails (phase 11, T12): the outbox of 0002 and 0033 for the export notice, the
-- deletion reminder, and the deletion certificate. A contact is neither a tenant user nor an
-- operator, and the certificate goes out after the tenant is deleted, so the rows keep the
-- recipient's address and language themselves and name no row of customer_contacts: setting the
-- contact list replaces its rows, which must not break a queued email. The rows outlive the tenant
-- (the deletion run leaves them) like the tenants tombstone they reference. The sweep's clean-up
-- deletes a sent row 30 days after sent_at and a failed row 30 days after its last attempt
-- (next_attempt_at, which a failure leaves as it was), so an address replaced in
-- customer_contacts does not stay here with no end date. Proof that the data was deleted is the
-- operator record, not these rows.
-- It holds no request content (NFR-2): the email names the tenant and dates, read when it is sent.
CREATE TABLE contact_outbox_emails (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  recipient_email text NOT NULL CHECK (recipient_email = lower(recipient_email) AND recipient_email <> ''),
  locale locale NOT NULL,
  template text NOT NULL CHECK (
    template IN ('tenant_export_ready', 'tenant_deletion_reminder', 'tenant_deletion_certificate')
  ),
  -- The tenant's end date this notice belongs to (day 1). A new date after a cancel earns new notices.
  ends_on date NOT NULL,
  status outbox_status NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 8),
  next_attempt_at timestamptz NOT NULL,
  -- The transport's error code only: a message could carry the address.
  last_error_code text,
  created_at timestamptz NOT NULL,
  sent_at timestamptz,
  CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
  -- One notice per kind, end date, and address, so a retried step queues nothing twice.
  CONSTRAINT contact_outbox_emails_once UNIQUE (tenant_id, template, ends_on, recipient_email)
);

CREATE INDEX contact_outbox_emails_due ON contact_outbox_emails (next_attempt_at)
  WHERE status = 'pending';
