-- Two database roles (ADR 0016): the owner migrates, the app connects as a member of watheeq_app.
-- The group role has no login; the deployment adds a login user that is a member of it.
-- Roles are cluster-wide, so the role is created only when missing.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'watheeq_app') THEN
    CREATE ROLE watheeq_app NOLOGIN;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO watheeq_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO watheeq_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO watheeq_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO watheeq_app;

-- The record of changes: the app can add to it and read it, nothing more.
REVOKE UPDATE, DELETE ON audit_events, operator_events FROM watheeq_app;

-- A table, sequence, or function a later migration adds gets the same grants.
-- Only the role that runs this migration is covered, which is the owner.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO watheeq_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO watheeq_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO watheeq_app;
