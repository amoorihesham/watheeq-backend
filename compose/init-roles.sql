-- Runs once when a database server starts empty (docker-entrypoint-initdb.d).
-- The `watheeq` user from POSTGRES_USER is the owner: it runs migrations and owns the tables.
-- The app connects as a member of the group role instead (ADR 0016); migration 0037 grants the group.
-- Local passwords only, never used outside this stack.
CREATE ROLE watheeq_app NOLOGIN;
CREATE ROLE watheeq_member LOGIN PASSWORD 'watheeq' IN ROLE watheeq_app;
