-- The GC's decisions on a person's deletion request (phase 9, T16, FR-8.13 to FR-8.15).
-- One row per decision, carried out or refused. The reason is the GC's own words, so it lives here
-- and never in the audit event (ADR 0005). The subject row stays after an erasure (ADR 0013), so
-- the link holds; `decided_by` is the GC at the time.
CREATE TABLE erasure_decisions (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT uuidv7(),
  user_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('carry_out', 'refuse')),
  reason text,
  decided_by uuid NOT NULL,
  decided_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES users (tenant_id, id),
  -- A refusal says why (FR-8.14); a carry out has nothing to explain.
  CONSTRAINT erasure_decisions_refusal_has_reason CHECK (decision <> 'refuse' OR reason IS NOT NULL),
  CONSTRAINT erasure_decisions_carry_out_no_reason CHECK (decision <> 'carry_out' OR reason IS NULL),
  CONSTRAINT erasure_decisions_reason_shape CHECK (
    reason IS NULL OR (btrim(reason, E' \t\r\n') <> '' AND char_length(reason) <= 2000)
  )
);

-- The list reads a tenant's decisions newest first.
CREATE INDEX erasure_decisions_by_time ON erasure_decisions (tenant_id, decided_at DESC, id DESC);
