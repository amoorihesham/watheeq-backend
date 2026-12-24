/**
 * What survives the deletion of a tenant (FR-O2.4, FR-O6.6, phase 11 plan, "What survives
 * deletion"): the `tenants` row as a tombstone, the customer's contacts and their outbox (the
 * sweep's clean-up removes sent and failed rows 30 days on), the suspension intervals phase 13
 * reads, the record of each deletion attempt (Watheeq's operator-side history of each deletion
 * attempt, with no tenant content), and the operator record, which has no foreign key to the tenant.
 * It lives with the tests, not the command: the run never touches these, and
 * `test/operator-record-writer.test.ts` keeps the operator record's name out of `src/`.
 */
export const TENANT_KEPT_TABLES = [
  'tenants',
  'customer_contacts',
  'contact_outbox_emails',
  'tenant_suspensions',
  'tenant_deletion_runs',
  'operator_events',
] as const;
