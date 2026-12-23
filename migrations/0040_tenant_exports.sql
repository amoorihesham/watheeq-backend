-- The tenant export (phase 11, T16, ADR 0017): one ZIP per tenant per end date, built by the sweep
-- when the read-only window starts and kept in storage under exports/<tenant_id>/ until deletion.
-- The key includes the end date, so a cancelled end and a new one never share a row or a file.
-- A row is 'building' from the first attempt (attempts and next_attempt_at carry the retry) and
-- 'ready' once the object is completely stored, which is when the export notice may be queued.
-- The row names a storage key and a size only: no request content (NFR-2).
-- The grants of migration 0037 cover the table by default; the rows are removed with the tenant's
-- other data by the deletion run (T19).
CREATE TYPE tenant_export_status AS ENUM ('building', 'ready');

CREATE TABLE tenant_exports (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  ends_on date NOT NULL,
  status tenant_export_status NOT NULL DEFAULT 'building',
  storage_key text,
  size_bytes bigint CHECK (size_bytes IS NULL OR size_bytes > 0),
  built_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, ends_on),
  CHECK ((status = 'ready') = (storage_key IS NOT NULL AND size_bytes IS NOT NULL AND built_at IS NOT NULL))
);

-- Serves the sweep's list of exports still to build.
CREATE INDEX tenant_exports_building ON tenant_exports (next_attempt_at) WHERE status = 'building';
