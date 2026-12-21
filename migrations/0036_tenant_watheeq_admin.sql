-- The Tenant-Admin an operator invited when creating the tenant, so the operator's view of the
-- invite follows that account and not whichever Tenant-Admin is oldest. Null for a tenant made
-- without an operator (provisioning, seeds). The key is composite like every tenant link
-- (ADR 0003); a null in either column skips the check, so a null admin is allowed. An erased
-- account keeps its row, so the link never dangles.
ALTER TABLE tenants
  ADD COLUMN watheeq_admin_id uuid,
  ADD FOREIGN KEY (id, watheeq_admin_id) REFERENCES users (tenant_id, id);
