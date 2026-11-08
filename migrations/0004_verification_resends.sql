-- Resend-verification calls (FR-2.3): at most 3 per email per hour (contract: /auth/resend-verification).
--
-- One row per accepted call, counted over a sliding hour. The limit is per email, not per account,
-- so an address without an account is limited the same way and the 429 reveals nothing about who
-- has one. Calls are recorded only for registered domains (the tenant is the domain's), since an
-- unregistered domain never gets an email and sign-up already tells anyone which domains exist.
--
-- The command deletes an email's rows older than an hour before counting, and refused calls add
-- no row, so the table holds at most 3 rows per email and needs no cleanup job.
CREATE TABLE verification_resends (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT uuidv7(),
  email text NOT NULL CHECK (email = lower(email)),
  called_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX verification_resends_by_email ON verification_resends (tenant_id, email, called_at);
