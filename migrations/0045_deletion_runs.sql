-- One record per deletion attempt (phase 12): when it began, when it ended, and how. It is opened
-- with the attempt it counts and closed with that attempt's outcome. It is Watheeq's own
-- operator-side history with no tenant content, so the deletion keeps it, and no failure reason is
-- stored, since an error text can carry object keys or row values.
CREATE TABLE tenant_deletion_runs (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT uuidv7(),
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  result text CHECK (result IN ('succeeded', 'failed')),
  PRIMARY KEY (tenant_id, id),
  CHECK ((finished_at IS NULL) = (result IS NULL))
);

CREATE UNIQUE INDEX tenant_deletion_runs_one_open ON tenant_deletion_runs (tenant_id)
  WHERE finished_at IS NULL;

CREATE INDEX tenant_deletion_runs_newest ON tenant_deletion_runs (tenant_id, started_at DESC);

-- The app opens and closes records and never removes one; the default grants of 0037 gave it DELETE.
REVOKE DELETE ON tenant_deletion_runs FROM watheeq_app;
