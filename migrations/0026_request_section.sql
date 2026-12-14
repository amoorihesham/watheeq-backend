-- The section stamp (phase 8, T8, Q3): the section a request belongs to, copied from its handler
-- when the request is accepted or reassigned, and null for a section-less handler.
--
-- Written by exactly three requests queries (accept, logging with acceptNow, and the handler
-- change that reassign and the handover share); every section rule reads this column, never the
-- handler's current membership, so moving a handler never rewrites a request's history.
--
-- No backfill: no section existed before this migration, so every existing request's stamp is
-- correctly null.
--
-- The composite foreign key keeps a stamp inside its own tenant. ON DELETE SET NULL (section_id)
-- nulls only the stamp column (tenant_id is NOT NULL and stays); it is the backstop for
-- `deleteSection`, which clears the stamps itself first.
--
-- Investigations are never stamped (FR-R11, FR-5.10, FR-6.8): the check is the guard no writer
-- can skip, and the null stamp is what sends every investigation down the GC path.
ALTER TABLE requests
  ADD COLUMN section_id uuid,
  ADD CONSTRAINT requests_section_fkey FOREIGN KEY (tenant_id, section_id)
    REFERENCES sections (tenant_id, id) ON DELETE SET NULL (section_id),
  ADD CONSTRAINT requests_investigation_has_no_section
    CHECK (service_type <> 'investigation' OR section_id IS NULL);

CREATE INDEX requests_section_idx ON requests (tenant_id, section_id) WHERE section_id IS NOT NULL;
