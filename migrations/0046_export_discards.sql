-- Stored export files to remove (phase 12, ADR 0017 amendment): each build stores its archive under
-- its own key, and a key that no export row will name any more is recorded here until the object is
-- gone. A row holds the tenant and the key (IDs and a date), never request content. A build can
-- finish after its tenant was deleted, so a row can name a deleted tenant (the tombstone stays).
CREATE TABLE tenant_export_discards (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT uuidv7(),
  storage_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

-- Serves the sweep's list of discards, oldest first, across tenants.
CREATE INDEX tenant_export_discards_oldest ON tenant_export_discards (created_at, id);

-- The app records, reads, and removes a discard and never changes one; the default grants of 0037
-- gave it UPDATE.
REVOKE UPDATE ON tenant_export_discards FROM watheeq_app;
