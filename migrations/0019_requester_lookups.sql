-- Requester lookups (GET /requesters/lookup, issue #20): at most 60 per user per hour.
--
-- One row per lookup let through, counted over a sliding hour, like verification_resends
-- (migrations 0004 and 0014). Unlike those, the count belongs to the caller, a known user of one
-- tenant, so it carries tenant_id and a composite link to that user like every tenant table.
-- The limit stops one handler's session from testing addresses in bulk, which would turn an
-- exact-address check into a list of who has an account.
--
-- Every lookup deletes all rows older than an hour first, and refused lookups add no row, so the
-- table holds at most 60 rows per user and needs no cleanup job.
CREATE TABLE requester_lookups (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT uuidv7(),
  user_id uuid NOT NULL,
  called_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);

CREATE INDEX requester_lookups_by_user ON requester_lookups (tenant_id, user_id, called_at);
CREATE INDEX requester_lookups_by_time ON requester_lookups (called_at);
