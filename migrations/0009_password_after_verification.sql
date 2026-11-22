-- No password until the email is proven (T25, closes pre-account hijacking).
--
-- Sign-up used to store the first caller's password on a pending account, so whoever signed up
-- first with someone else's address got that password activated when the owner clicked the link.
-- Now a pending account has no password at all, and verifying the email is what sets it.
--
-- password_hash was already nullable (seeded, prepared and erased users have none), so the column
-- stays as it is. What is new is the guarantee: a pending account can never hold a hash, so no
-- code path can bring the old hole back. The reverse (every other status holds a hash) is not
-- true, so the check goes one way only.
--
-- Accounts pending today carry a password somebody chose before proving the inbox. Drop it, so
-- the constraint holds and the old hole closes for them too; their link still works and now asks
-- for a password.
UPDATE users SET password_hash = NULL WHERE status = 'pending_verification';

ALTER TABLE users
  ADD CONSTRAINT users_pending_has_no_password
  CHECK (status <> 'pending_verification' OR password_hash IS NULL);
