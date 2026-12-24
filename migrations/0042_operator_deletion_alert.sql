-- The deletion-failure alert (phase 11, T20): an operator email to every active Owner when a
-- tenant's deletion run fails, through the operator outbox of 0033 with the same retries. The
-- template list of 0033 gains `tenant_deletion_failed`; its link is the tenant's page on the
-- operator app (/tenants/<id>), which holds an ID only, never customer data (FR-O0.2).
ALTER TABLE operator_outbox_emails DROP CONSTRAINT operator_outbox_emails_template_check;
ALTER TABLE operator_outbox_emails ADD CONSTRAINT operator_outbox_emails_template_check
  CHECK (template IN ('operator_invited', 'operator_relink', 'tenant_deletion_failed'));
