-- The end timeline of phase 12 (ADR 0016, amendment of 2026-12-24). The end date is day 1: a
-- tenant is read-only through day 30, and its deletion is due from 00:00 Riyadh of day 31.
--
-- This supersedes the day numbers in the comments of migrations 0038 and 0041 (day 28 as the last
-- read-only day, day 29 as the deletion day). Those files stay as they ran.
--
-- CREATE OR REPLACE keeps each function's owner and grants. It does not keep the other attributes,
-- so volatility, SECURITY DEFINER, and search_path are restated.

-- Riyadh is UTC+3 all year; day 31 is the end date plus 30 days.
CREATE OR REPLACE FUNCTION tenant_deletion_due(ends_on date, at timestamptz) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT ends_on + 30 <= (at AT TIME ZONE 'Asia/Riyadh')::date $$;

-- The tenant row is locked before it is judged. A cancel that has not committed makes the call
-- wait, and the row it then judges is the committed one.
CREATE OR REPLACE FUNCTION delete_tenant_audit_events(target_tenant_id uuid) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  tenant_ends_on date;
  removed bigint;
BEGIN
  SELECT t.ends_on INTO tenant_ends_on FROM public.tenants t WHERE t.id = target_tenant_id
     FOR NO KEY UPDATE;
  IF tenant_ends_on IS NULL
     OR NOT public.tenant_deletion_due(tenant_ends_on, pg_catalog.now()) THEN
    RAISE EXCEPTION 'the deletion day of tenant % has not come', target_tenant_id
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  PERFORM pg_catalog.set_config('watheeq.deleting_audit_tenant', target_tenant_id::text, true);
  DELETE FROM public.audit_events WHERE tenant_id = target_tenant_id;
  GET DIAGNOSTICS removed = ROW_COUNT;
  PERFORM pg_catalog.set_config('watheeq.deleting_audit_tenant', '', true);
  RETURN removed;
END;
$$;
