-- Failed login attempts (T14): 5 per email and 30 per IP address within 15 minutes.
--
-- One row per attempt that was let through to the password check and has not been cleared since.
-- The row is written BEFORE the password is checked and removed if the attempt turns out not to
-- be a failure, so two attempts at the same instant cannot both slip under the limit.
-- The email is whatever the caller typed, lower-cased, whether or not an account holds it, so
-- the limit and the 429 reveal nothing about who has an account, and an unknown-email spray
-- still fills its IP's count.
--
-- Every attempt deletes all rows older than 15 minutes first, and refused attempts add no row,
-- so the table holds at most 5 rows per email and 30 per IP and needs no cleanup job.
CREATE TABLE login_failures (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  email text NOT NULL CHECK (email = lower(email)),
  ip text NOT NULL,
  failed_at timestamptz NOT NULL
);

CREATE INDEX login_failures_by_email ON login_failures (email, failed_at);
CREATE INDEX login_failures_by_ip ON login_failures (ip, failed_at);
