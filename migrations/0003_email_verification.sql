-- Email verification (FR-2.3): the single-use link a new requester gets after sign-up.
--
-- One row per user, so sending a new link replaces the old one and the old one stops working
-- (resend, T12). Using the link deletes the row, so a link works once.
--
-- Only a SHA-256 hash of the token is stored. The token is 32 random bytes, so a hash cannot be
-- reversed by guessing, and a database leak exposes no working link. A slow hash such as scrypt
-- exists to protect guessable secrets (passwords); a random token gains nothing from it, and a
-- fast hash lets the link be looked up by an index.
CREATE TABLE email_verifications (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  token_hash bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  CHECK (expires_at > created_at)
);
