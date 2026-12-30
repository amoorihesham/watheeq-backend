/**
 * Every `text`, `varchar`, `text[]`, and `jsonb` column of the database, and what erasure does
 * about it (Q1, ADR 0013). This is the one list: `test/erasure-leaves-no-trace.test.ts` reads
 * the columns from `information_schema` and fails when one is missing here, or listed here
 * but gone, so a column added in a later phase makes you decide this before the check passes.
 * It lives beside the code that erases (`users/commands/clear-personal-data.ts`), so a change
 * to one is reviewed with the other.
 *
 * - `erased`: the person's own data; `clearPersonalData` removes it (the row, or the value). The
 *   walk's before-check demands that her name or email sits in every `erased` column at once
 *   (a hash and a link by row), so an `erased` column the erasure does not clear fails the walk.
 * - `company_record`: text the company keeps after the person goes: a request's subject and
 *   description, file names on the request itself, a decision's reason written by the GC.
 *   It may name a person only if someone else wrote it (Q1 (a)).
 * - `never_personal`: codes, IDs, keys, settings, and audit data, which holds IDs and codes only
 *   (ADR 0005), so it can never hold a name or an email.
 */
export type ErasureClass = 'erased' | 'company_record' | 'never_personal';

export const ERASURE_COLUMNS: Readonly<Record<string, ErasureClass>> = {
  'attachments.content_type': 'never_personal',
  // Names of files on a person's messages and of their unattached uploads become `deleted`; the
  // rest are the company's.
  'attachments.filename': 'erased',
  'attachments.storage_key': 'never_personal',
  'audit_events.action': 'never_personal',
  'audit_events.actor_kind': 'never_personal',
  'audit_events.data': 'never_personal',
  'audit_events.target_type': 'never_personal',
  'calendar_days.hours_end': 'never_personal',
  'calendar_days.hours_start': 'never_personal',
  'calendar_days.name_ar': 'never_personal',
  'calendar_days.name_en': 'never_personal',
  // The customer's chosen contacts for notices: the contract record, kept after the tenant is
  // deleted (FR-O6.6), and not a tenant user's own data.
  // The queued notices keep the contact's address and language, apart from the contacts list, so
  // replacing the list never breaks a queued email; kept like the list (FR-O6.6).
  'contact_outbox_emails.last_error_code': 'never_personal',
  'contact_outbox_emails.recipient_email': 'company_record',
  'contact_outbox_emails.template': 'never_personal',
  'customer_contacts.email': 'company_record',
  'customer_contacts.name': 'company_record',
  'email_domains.domain': 'never_personal',
  'erasure_decisions.decision': 'never_personal',
  'erasure_decisions.reason': 'company_record',
  'login_failures.email': 'erased',
  'login_failures.ip': 'never_personal',
  'messages.body': 'erased',
  'messages.send_back_from_stage_key': 'never_personal',
  'messages.send_back_to_stage_key': 'never_personal',
  // Operator tables (phase 10) hold Watheeq staff, not a tenant's people: an address or name there
  // is the company's own record of its staff, so it is `company_record`; the rest are codes and
  // tokens. The exception is the sign-in failure log, which keeps whatever address anyone typed,
  // so it is `erased` like `login_failures.email`.
  'operator_events.action': 'never_personal',
  'operator_events.data': 'never_personal',
  'operator_events.target_type': 'never_personal',
  'operator_links.pending_secret': 'never_personal',
  'operator_links.purpose': 'never_personal',
  'operator_login_failures.email': 'erased',
  'operator_login_failures.ip': 'never_personal',
  'operator_outbox_emails.last_error_code': 'never_personal',
  'operator_outbox_emails.link_path': 'never_personal',
  'operator_outbox_emails.template': 'never_personal',
  'operators.email': 'company_record',
  'operators.name': 'company_record',
  'operators.password_hash': 'never_personal',
  'operators.role': 'never_personal',
  'operators.status': 'never_personal',
  'operators.totp_secret': 'never_personal',
  'outbox_emails.last_error_code': 'never_personal',
  'outbox_emails.link_path': 'erased',
  'requests.confirmed_description': 'company_record',
  'requests.confirmed_subject': 'company_record',
  'requests.confirmed_urgent_reason': 'company_record',
  'requests.reference': 'never_personal',
  'requests.rejection_reason': 'company_record',
  'requests.requested_description': 'company_record',
  'requests.requested_subject': 'company_record',
  'requests.requested_urgent_reason': 'company_record',
  'requests.stage_key': 'never_personal',
  'schema_migrations.checksum': 'never_personal',
  'schema_migrations.name': 'never_personal',
  'sections.name': 'never_personal',
  'tenant_deletion_runs.result': 'never_personal',
  'tenant_export_discards.storage_key': 'never_personal',
  'tenant_exports.storage_key': 'never_personal',
  'tenants.name': 'never_personal',
  'users.email': 'erased',
  'users.name': 'erased',
  'users.password_hash': 'erased',
  'users.time_zone': 'never_personal',
  'verification_resends.email': 'erased',
  'working_calendars.time_zone': 'never_personal',
  'working_calendars.work_days': 'never_personal',
  'working_calendars.working_end': 'never_personal',
  'working_calendars.working_start': 'never_personal',
};
