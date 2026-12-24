-- The stop of a tenant's deletion (phase 12). `deletion_stopped_at` is set when the last allowed
-- run fails; the sweep then skips the tenant until an engineer clears it.
ALTER TABLE tenants ADD COLUMN deletion_stopped_at timestamptz;

-- The template list of 0042 gains `tenant_deletion_stopped`, the urgent email of the stop.
ALTER TABLE operator_outbox_emails DROP CONSTRAINT operator_outbox_emails_template_check;
ALTER TABLE operator_outbox_emails ADD CONSTRAINT operator_outbox_emails_template_check
  CHECK (template IN
    ('operator_invited', 'operator_relink', 'tenant_deletion_failed', 'tenant_deletion_stopped'));
