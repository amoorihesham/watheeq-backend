-- Tenant lifecycle (phase 11, ADR 0017): suspension, the end date, the deletion run's bookkeeping,
-- and the customer contacts. The grants of migration 0037 cover the new tables by default.

-- A suspension is an interval so phase 12 can count no seats on suspended days (FR-O3.3). The
-- partial unique index allows one open interval per tenant. The rows survive the tenant's deletion.
CREATE TABLE tenant_suspensions (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT uuidv7(),
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);

CREATE UNIQUE INDEX tenant_suspensions_one_open ON tenant_suspensions (tenant_id)
  WHERE ended_at IS NULL;

-- ends_on is a Riyadh calendar date: day 1 is the end date, read-only through day 28, deletion due
-- from day 29. The rest is the deletion run's record, kept on the row that survives as a tombstone.
ALTER TABLE tenants
  ADD COLUMN ends_on date,
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN backups_expire_on date,
  ADD COLUMN deletion_attempts integer NOT NULL DEFAULT 0 CHECK (deletion_attempts >= 0),
  ADD COLUMN deletion_next_at timestamptz,
  ADD COLUMN deletion_failed_at timestamptz,
  ADD CONSTRAINT tenants_deleted_has_end CHECK (deleted_at IS NULL OR ends_on IS NOT NULL),
  ADD CONSTRAINT tenants_backup_expiry_needs_deletion CHECK (
    backups_expire_on IS NULL OR deleted_at IS NOT NULL
  );

-- The people at the customer who get the export and deletion notices: neither tenant users nor
-- operators, so no link to either. One to five per tenant is the command's rule. The rows are the
-- contract record and outlive the tenant (FR-O6.6).
CREATE TABLE customer_contacts (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT uuidv7(),
  name text NOT NULL CHECK (btrim(name, E' \t\r\n') <> '' AND char_length(name) <= 200),
  email text NOT NULL CHECK (email = lower(email) AND email <> ''),
  locale locale NOT NULL DEFAULT 'ar',
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT customer_contacts_email_unique UNIQUE (tenant_id, email)
);
