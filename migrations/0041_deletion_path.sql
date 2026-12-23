-- The deletion path through the append-only rule of audit_events (ADR 0016, phase 11 Q6).
--
-- Migration 0001 left a comment: "Deleting a whole tenant (FR-8.12c) is an operator path outside
-- the app, added when it is built." This is that path, and it is inside the app's reach on
-- purpose (FR-O6.5, no operator step on day 29) but only through one guarded function:
--
--   * delete_tenant_audit_events(tenant_id) is owned by the migration owner and runs with its
--     rights (SECURITY DEFINER), so watheeq_app needs no DELETE right on audit_events.
--   * It refuses unless the tenant's day 29 (end date + 28 days) is on or before the database's
--     own date in Riyadh. The clock is the database's, not the app's, so the app's password alone
--     cannot remove a live tenant's record.
--   * The delete trigger lets a row go only while the function has marked this transaction with
--     that tenant's ID, and only for the function's owner. The function clears the mark before it
--     returns. UPDATE and TRUNCATE stay refused for everyone.
--   * EXECUTE is revoked from PUBLIC and granted to watheeq_app only.
--   * Every function here sets search_path with pg_temp last and names its relations with their
--     schema. Without that, PostgreSQL looks in the session's temp schema first for a relation, and a
--     member could shadow `tenants` with a temp table that says a live tenant is due.

-- The date rule in one place, so a test can feed it instants around Riyadh midnight.
-- Riyadh is UTC+3 all year; day 29 is the end date plus 28 days.
CREATE FUNCTION tenant_deletion_due(ends_on date, at timestamptz) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT ends_on + 28 <= (at AT TIME ZONE 'Asia/Riyadh')::date $$;

CREATE FUNCTION delete_tenant_audit_events(target_tenant_id uuid) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  tenant_ends_on date;
  removed bigint;
BEGIN
  SELECT t.ends_on INTO tenant_ends_on FROM public.tenants t WHERE t.id = target_tenant_id;
  IF tenant_ends_on IS NULL OR NOT public.tenant_deletion_due(tenant_ends_on, now()) THEN
    RAISE EXCEPTION 'the deletion day of tenant % has not come', target_tenant_id
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  PERFORM set_config('watheeq.deleting_audit_tenant', target_tenant_id::text, true);
  DELETE FROM public.audit_events WHERE tenant_id = target_tenant_id;
  GET DIAGNOSTICS removed = ROW_COUNT;
  PERFORM set_config('watheeq.deleting_audit_tenant', '', true);
  RETURN removed;
END;
$$;

-- The two trigger functions of migrations 0001 and 0034 predate the default that keeps PUBLIC off
-- new functions (0037); a trigger fires without EXECUTE, so closing them changes nothing else.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION delete_tenant_audit_events(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION tenant_deletion_due(date, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION delete_tenant_audit_events(uuid) TO watheeq_app;
GRANT EXECUTE ON FUNCTION tenant_deletion_due(date, timestamptz) TO watheeq_app;

-- DELETE gets its own trigger; UPDATE keeps refuse_audit_change.
CREATE FUNCTION refuse_audit_delete() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  IF current_setting('watheeq.deleting_audit_tenant', true) = OLD.tenant_id::text
     AND current_user = (SELECT pg_catalog.pg_get_userbyid(proowner) FROM pg_catalog.pg_proc
                          WHERE oid = 'public.delete_tenant_audit_events(uuid)'::pg_catalog.regprocedure) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit_events is append-only: % refused', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER audit_events_append_only ON audit_events;
CREATE TRIGGER audit_events_append_only
  BEFORE UPDATE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION refuse_audit_change();
CREATE TRIGGER audit_events_delete_guard
  BEFORE DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION refuse_audit_delete();
