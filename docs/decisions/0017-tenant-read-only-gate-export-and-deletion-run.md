# 0017 - Tenant lifecycle: one read-only gate, a stored export built by the sweep, and deletion as a sweep step

Status: accepted, 2026-12-22; amended 2026-12-24

## Context
A suspended tenant, and an ended tenant during its 28 read-only days, must refuse every change and still read and download (FR-O5.1, FR-O6.2).
The General Counsel downloads a complete export in that window (FR-8.12b), and on day 29 the system deletes every row and stored file of the tenant (FR-8.12c, FR-O6.5).
Phase 11 questions Q1 to Q4 shape this.
The export's file layout is what customers keep, and moving the gate later touches every command, so both are hard to change.

## Options
- Gate: one check on the tenant host before the handler, or every tenant command locks the tenant row first and judges the state on it, or a shared tenant transaction in every command.
- Clocks: keep running during a suspension, or pause as a tenant-wide pause kind.
- Export: a ZIP built once and stored, or built on each download and streamed, or a JSON document with a link per file.
- ZIP writing: add `yazl` and `yauzl`, or write a ZIP64 writer with `node:zlib`.

## Decision
- One gate on the tenant host, a Fastify `preValidation` hook that runs after the session hook and before the body is validated, so its 409 comes before 403, 404, and 422.
  An operation that is not a read (not `GET`) and not marked `x-when-read-only: allowed` in the contract is refused with 409 `tenant_suspended` or `tenant_ended` while the tenant is suspended or read-only.
  The marked operations are sign-in, sign-out, password reset, and email verification.
  Sign-up is unauthenticated and always 202, so in such a tenant it answers the same 202, creates nothing, and sends nothing.
  Email verification is marked, and a token that belongs to no pending account is answered as usual (400 `token_invalid`), but a token of a pending account is refused by the command with 409 (a new person joining is a change), and the resend sends nothing for such a tenant.
  The sweep checks the same derived state per tenant.
  A command already past the gate when the suspension commits finishes, so one write can land just after it; this sub-second gap is accepted.
  A lock inside the gate would end before the command's own transaction starts, so it would not close the gap.
- A suspension does not pause the SLA clocks.
  Alerts that crossed while the tenant was suspended fire on the first pass after resume.
- The sweep builds one ZIP per tenant when its read-only window starts and stores it under `exports/<tenantId>/`.
  The GC downloads it straight from the store through a short-lived link; the API never streams it.
  The layout is `requests/<reference>/request.json` (the request, its history, thread, internal notes, questions and answers), `requests/<reference>/files/...`, `record-of-changes.json`, `people.json` (names and emails, erased people as erased), and `export.json` (`{ "formatVersion": 1 }`, the version marker of this layout).
  A file sits at `requests/<reference>/files/<attachment id>/<file name>`, and each `request.json` lists its files with that path.
  The file name is the person's own, made safe as one path part: `/`, `\`, `<>:"|?*`, and control characters become `_`; trailing dots and spaces are dropped; a Windows device name (CON, PRN, AUX, NUL, COM1-9, LPT1-9, with or without an extension, any case) gets a `_` in front; the name is cut to 200 UTF-8 bytes between characters, keeping a short extension; an empty result is `file`.
  `people.json` and `record-of-changes.json` are arrays, as `GET /users` and the tenant's record of changes show them.
  The object is stored at `exports/<tenantId>/<end date>/export.zip`, one per tenant and end date; a failed build is retried after 1, 5, 15, then every 60 minutes.
  Operators never see the link, since the file is request content (FR-O0.2).
- `yazl` is added to `dependencies`, used only by the sweep to build the export, and `yauzl` to `devDependencies`, used only by tests to read the archive back with an independent reader.
  Both sit behind one wrapper module, `platform/archive/zip.ts`.
- Deletion is a sweep step.
  It deletes the tenant's stored objects by prefix (`attachments/<tenantId>/`, `exports/<tenantId>/`) first, then every row in one transaction, then marks the tenant deleted and writes `tenant.deleted` to the operator record.
  A failed run is recorded, retried hourly, and alerts every active Owner (NFR-O4).
  The `tenants` row stays as a tombstone, with the customer contacts, their outbox, the suspension intervals, and `operator_events`.

## Consequences
- No command changes for the gate, and a new command cannot forget it, because it is classified by the contract.
  Trigger to move to a lock or a shared transaction: billing (phase 13) or a customer contract needs nothing written after the suspension instant.
- The tenant's oversight figures can show breaches its team could not prevent during a suspension.
  Trigger for a tenant-wide pause: a GC disputes breach figures from a suspension.
- Storage holds a second copy of the tenant's files until deletion, and a build can take minutes, so the sweep logs the build time.
  Trigger to give exports their own loop: a build longer than 30 seconds.
- Changing the file layout later breaks what customers built on it, so it changes only with a version marker in the archive.
- The first new runtime dependency since the stack ADR.
  Removing it later means rewriting the one wrapper module as a `node:zlib` writer, with ZIP64 records, data descriptors, and UTF-8 file names to get right.
- Deletion deletes requests before users, against the users-before-requests lock rule.
  It is safe only while the gate refuses every tenant session from day 29 and deletion runs inside the sweep; a caller outside the sweep breaks that.

## Amendment, 2026-12-24
The owner changed the end timeline and what happens to the export of a cancelled end ([phase-12.md](../phases/phase-12.md), Q1 and Q2).
The gate, the archive's file layout, and deletion as a sweep step stay as decided.
Phase 12 builds the changes below.
The new days are built (migration 0043).
The daily retries, the stop, the attempt records, and the new handling of a stored export are not built yet; until they are, the code follows the decision above for them.

### Days
- An ended tenant is read-only for 30 days, where its end date is day 1, and can read and download through day 30.
- From 00:00 Riyadh of day 31 the gate refuses every tenant session and the system deletes the tenant.
  The lock-order consequence above holds from day 31.
- The promise is deletion within 35 days of the end date.

### Failed deletion
- A failed run is retried once a day, at 00:00 Riyadh, at most 5 times; this replaces the hourly retry.
- The first failure alerts every active Owner, and the retries alert no one.
- When the fifth retry fails, the retries stop (`tenants.deletion_stopped_at`), every active Owner gets an urgent email, and the operator record gets `tenant.deletion_stopped`.
  An engineer clears the stop once the cause is fixed.
- `TenantState` gets no new value; a stopped tenant stays `deleting`, and the operator API shows a deletion summary and the list of attempts.
  A new `deletion_stopped` state was considered and replaced by the owner with that summary and list.
- Every attempt has a record in `tenant_deletion_runs`: when it started and ended, and whether it succeeded or failed.
  A run whose process died is recorded as failed by the next pass.
  The deletion keeps these records with the tombstone, as Watheeq's operator-side history with no tenant content.

### Stored export
- Each build stores its file at `exports/<tenantId>/<end date>/<build id>/export.zip`.
  This replaces the one key per tenant and end date, so a late retry of a delete can never remove a newer export of the same end date.
- A cancelled end deletes its export at once.
  The cancel's transaction deletes the export row and records the file's key in `tenant_export_discards`.
  Right after the commit the cancel deletes the file, with a 5 second timeout, and then that record.
  When the store call fails, the cancel still succeeds and the sweep retries on every pass until the file is gone.
- A build that finishes after its end was cancelled records its own key in the same table.
- Rejected: deleting inside the cancel's transaction, which holds the tenant row during a store call and lets a store failure fail the cancel; and deleting once after the commit, which leaves a failed delete to the bucket's 35-day lifecycle rule.
