-- The operator record (phase 10, FR-O0.4): what operators did, kept apart from every tenant's
-- audit_events. IDs, codes, and dates only, never names or text (ADR 0005).
-- tenant_id is a plain column with no foreign key: the record must outlive a deleted tenant
-- (phase 11) and may hold events with no tenant. operator_id is null for the owner-creation script.
CREATE TABLE operator_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  operator_id uuid REFERENCES operators (id),
  action text NOT NULL CHECK (action <> ''),
  tenant_id uuid,
  target_type text NOT NULL CHECK (target_type <> ''),
  target_id uuid NOT NULL,
  data jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data) = 'object'),
  at timestamptz NOT NULL
);

-- The list reads the record newest first.
CREATE INDEX operator_events_by_time ON operator_events (at DESC, id DESC);

-- Append-only, enforced by the database as for audit_events (NFR-4).
CREATE FUNCTION refuse_operator_event_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'operator_events is append-only: % refused', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER operator_events_append_only
  BEFORE UPDATE OR DELETE ON operator_events
  FOR EACH ROW EXECUTE FUNCTION refuse_operator_event_change();

-- TRUNCATE skips row triggers, so it gets its own statement trigger.
CREATE TRIGGER operator_events_no_truncate
  BEFORE TRUNCATE ON operator_events
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_operator_event_change();

-- Who did a tenant audit event: a person of the tenant ('user', actor_id set), the app itself
-- ('system'), or Watheeq ('watheeq', never saying which operator; ADR 0015). Existing rows are
-- 'user' where actor_id is set and 'system' otherwise.
ALTER TABLE audit_events ADD COLUMN actor_kind text NOT NULL DEFAULT 'system'
  CONSTRAINT audit_events_actor_kind_known CHECK (actor_kind IN ('user', 'system', 'watheeq'));

-- The backfill is an UPDATE, which the append-only trigger refuses; lift it for this one statement.
ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only;
UPDATE audit_events SET actor_kind = 'user' WHERE actor_id IS NOT NULL;
ALTER TABLE audit_events ENABLE TRIGGER audit_events_append_only;

ALTER TABLE audit_events ADD CONSTRAINT audit_events_actor_kind_matches_actor
  CHECK ((actor_kind = 'user') = (actor_id IS NOT NULL));

-- Until recordAuditEvent sets actor_kind itself (phase 10, T14), an insert that names an actor and
-- leaves the kind at its default means 'user'. An explicit 'watheeq' with an actor still fails the
-- check above. T14 drops this trigger once the code sets the kind.
CREATE FUNCTION default_audit_actor_kind() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.actor_id IS NOT NULL AND NEW.actor_kind = 'system' THEN
    NEW.actor_kind := 'user';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER audit_events_default_actor_kind
  BEFORE INSERT ON audit_events
  FOR EACH ROW EXECUTE FUNCTION default_audit_actor_kind();
