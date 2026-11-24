-- Password reset (FR-8.1): the single-use link an active user gets when they forgot their password.
--
-- Same shape as email_verifications (migration 0003): one row per user, so asking again replaces
-- the old link and it stops working; using the link deletes the row, so it works once.
-- Only a SHA-256 hash of the token is stored, for the reasons given there.
CREATE TABLE password_resets (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  token_hash bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  CHECK (expires_at > created_at)
);
