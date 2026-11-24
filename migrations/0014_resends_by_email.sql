-- The hourly limit on account emails (resend, sign-up again, password reset) counts by email alone.
--
-- Until now a call was counted under the tenant of the email's domain, and calls on an
-- unregistered domain were not counted at all. Password reset must reach accounts outside every
-- registered domain (`outside_domains`, or a domain removed after the account joined), so it had
-- to count those under the account's tenant, and then the 4th call answered 429 where an address
-- nobody holds answered 202: the limit told who has an account.
-- Counting by the typed email, like login_failures (migration 0006), limits every address the
-- same way, so the 429 reveals nothing. The email is not a tenant's data until an account holds it.
--
-- Every call now deletes all rows older than an hour, not only its own email's, so addresses that
-- are never asked for again do not pile up; the table still needs no cleanup job.
ALTER TABLE verification_resends DROP CONSTRAINT verification_resends_pkey;
DROP INDEX verification_resends_by_email;
ALTER TABLE verification_resends DROP COLUMN tenant_id;
ALTER TABLE verification_resends ADD PRIMARY KEY (id);
CREATE INDEX verification_resends_by_email ON verification_resends (email, called_at);
CREATE INDEX verification_resends_by_time ON verification_resends (called_at);
