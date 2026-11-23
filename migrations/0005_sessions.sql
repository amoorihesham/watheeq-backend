-- Sessions (ADR 0007): one row per logged-in browser.
--
-- The cookie holds a random 32-byte ID; only its SHA-256 hash is stored, so a database leak
-- exposes no working session. A random ID cannot be guessed, so a fast hash is enough and
-- lets the lookup use the primary key.
--
-- Expiry is derived, not scheduled: a session is alive while now is before last_seen_at + 30 min
-- and before created_at + 12 h. Dead rows are removed by the sweep (phase 3).
CREATE TABLE sessions (
  id_hash bytea PRIMARY KEY CHECK (length(id_hash) = 32),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  CHECK (last_seen_at >= created_at)
);

-- Postgres does not index the referencing side of a foreign key by itself.
-- This serves "end all of this user's sessions" (deactivation, password reset).
CREATE INDEX sessions_tenant_id_user_id ON sessions (tenant_id, user_id);
