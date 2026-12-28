# Watheeq - Roadmap

Inputs: [prd.md](prd.md), [design.md](design.md), [decisions/](decisions/), and the contract [openapi.yaml](../contracts/openapi.yaml) v0.1.
Status: agreed 2026-11-04.

## 1. Riskiest unknown and how phase 1 proves it

The riskiest unknown is the clock engine, the code that turns stored facts and the working calendar into notice and SLA deadlines.
Every deadline, every escalation, and every oversight figure depends on it, so a wrong model would force rework under every later phase.
Its inputs pull against each other: Ramadan hours, holidays added mid-request, pauses, and the rule that reduced hours never shorten real working time (FR-1.7).
Phase 1 proves the engine against the full NFR-7 set of expected deadlines before any feature depends on it.
Phase 1 then puts it under a real request: a submitted request shows its notice deadline, computed from the seeded calendar, in the GC's triage queue.
Phase 2 adds the SLA clock, and phase 4 adds pauses to the running engine, which is its second hardest part.

The second risk is the visibility builder, because one query that skips it leaks across tenants or past need-to-know.
It is not a phase of its own: phase 1 builds it because every read goes through it, and every phase adds NFR-3 tests for its endpoints.

## 2. Phases

| # | Goal | Journeys | Endpoints finalised | Size |
|---|---|---|---|---|
| 1 | A requester signs up and submits, and the GC sees it in triage with a live notice deadline | J2 full, J4 step 1, J1 as a seeded tenant | auth signup, verify, resend, login, logout; `/me`; `/service-types`; `/requests` list and create (requester only); `/requests/{id}` read; `/attachments` | M |
| 2 | The GC accepts with a handler, edits, or rejects, and the request gets its SLA deadline | J4 steps 2-5, J8 password reset | accept, reject, edit; password reset; `/users` list; `/notifications` | S |
| 3 | The handler works a request through its stages and GC approval to closure | J5 steps 1, 4, 5 | move, approve, send-back, close, withdraw; `/requests/{id}/history`; messages (thread and internal note); attachment download link | M |
| 4 | Questions to the requester and waits on the court pause the clock, and answers resume it | J5 steps 2-3 | messages (question and answer); court-wait, court-resume | M |
| 5 | Legal logs requests that came in another way, and the GC reassigns work | J3 full, J4 reassignment | `/requests` create (on behalf, `acceptNow`); accept-invite; reassign | S |
| 6 | Late work alerts the right person, and the GC sees the whole department at a glance | J6 without sections, J7 GC view | `/oversight` (GC scope) | M |
| 7 | A tenant configures itself without the operator | J1 full except sections | email domains, calendar, calendar days, SLA policies, users read and invite, roles, `/audit-events` | M |
| 8 | Sections and their managers work through visibility, approval, escalation, and oversight | J1 sections, section manager parts of J5-J7 | `/sections`; `/oversight` (section scope) | M |
| 9 | People come and go without losing work or leaking data | J8 steps 2-6 | deactivate, reactivate, change-requester, `/gc-appointment`, `/outgoing-gc/end`, `/erasure-requests`, `/requests/{id}` delete | M |
| 10 | Operators sign in with a second factor, an Owner manages them, and an operator creates a tenant | O1, O2 (operator-prd.md) | operator sign-in, enrolment, operators, operator record, tenants create, read, rename, Tenant-Admin invite; tenant `AuditEvent.actorKind` | M |
| 11 | A tenant is suspended, resumed, ended, exported, and deleted on time | O5, O6 | suspend, resume, end date, export, deletion run, deletion certificate; a minimal contract record for the customer contacts | M |
| 12 | A tenant's end follows the 35-day timeline, and a stuck deletion is stopped and escalated | O6 (changes) | end date, export window, deletion run, and certificate on the new days; the deletion summary on `Tenant` and `listTenantDeletionRuns`; the urgent deletion email | M |
| 13 | Seat-days are counted and priced to the halala | O3 | contract records, seat reports, renewal | M |
| 14 | Support answers "I can't log in" without a script | O4 | find a person, health card, failed emails, Tenant-Admin recovery | S |

Every phase runs locally; the first deployment to the Saudi provider comes with the first version, after phase 9.

Before the first deployment (collected during the build; each phase retro adds to it):
- Set Fastify `trustProxy` to the real proxy, or every client shares the proxy's IP and the per-IP login limit locks them out together (phase 1, T14).
- Add an abort-incomplete-multipart-uploads lifecycle rule on the attachments bucket, since a crash mid-upload leaves parts behind (phase 1, T17).
- Size instance memory for scrypt: up to four 128 MiB hashes at once per instance during a burst of logins or sign-ups (phase 1, T11).
- Add SMTP credentials to config if the production relay needs them (phase 1, T10).
- Set `S3_PUBLIC_ENDPOINT` to a storage host the browser can reach, if production storage sits on a private address, or presigned links do not open (phase 3, T11).
- Leave `SWEEP_ENABLED` unset or true in production; false stops escalations, emails, and every clean-up, and exists only for the demo tests (phase 4, T12).
- Check the fixed 5-second S3 timeouts (`S3_TIMEOUT_MS`) against the real store's latency, since a slow in-region store would fail sweep clean-ups that a local one passes (phase 4, T10).
- Review the `Dockerfile` for production: it was built for the e2e test profile (issue #21), so check how secrets arrive, add a health endpoint, and publish the image to a registry, which also lets the frontend pull the profile instead of building it (ADR 0012).
- Before the first deployment, set a Content-Security-Policy in the server that serves the pages (ADR 0018).
  Tenant pages and operator pages share one origin, so a script injected into any page can use the session of an operator signed in on that browser, and the `Origin` check cannot stop it.
  List the SHA-256 hash of the inline theme script in `index.html` under `script-src`, or the page flashes light for dark-mode users and logs a CSP violation on every load (frontend phase 2a, T4).
- Set up the two database users (phase 11, ADR 0016):
  - The owner of the tables runs migrations only: `pnpm db:migrate` reads `MIGRATION_DATABASE_URL`, and that URL is never in the running app's environment.
  - Create the login the app uses as a member of the group role: `CREATE ROLE <app_login> LOGIN PASSWORD '<secret>' IN ROLE watheeq_app`, with its own long random password from the secret store, never the local `watheeq` one from `compose/init-roles.sql`.
  - The group role `watheeq_app` is created by migration 0037 if it is missing, and the migration grants it everything the app needs, so run the migration before the first start.
  - The running app's environment has `DATABASE_URL` for that login and no `MIGRATION_DATABASE_URL`.
  - Check once after the first deployment that the app login cannot update or delete `audit_events`.
  - If the managed Postgres refuses `CREATE ROLE` to the owner, have the provider or an infrastructure script create `watheeq_app` and the login, and change migration 0037 to grant to that role without creating it (ADR 0016, consequences).
  - If the migration owner does not own schema `public`, the owner of the schema must run `GRANT USAGE ON SCHEMA public TO watheeq_app` itself, because the migration's own grant is then refused.
- Make the proxy forward `/api/` and `/op/` to the API unchanged, on the same web address as the pages (ADR 0018).
  Match `/op/` with the slash, so the page `/operator` is not sent to the API.
- Set `APP_BASE_URL` to the web app's real origin: it is the only `Origin` accepted on state-changing calls, and the base of every email link.
- Put `OPERATOR_SECRET_KEY` in the secret store: 32 random bytes as base64 from `openssl rand -base64 32`, never the `.env.example` value; it seals every operator's authenticator secret, so losing it locks every operator out of sign-in until each one enrols again (phase 10, ADR 0015).
- Run `pnpm operator:create-owner <email> <name>` once after the first deployment to invite the first Owner; the enrol link goes to that mailbox (phase 10).
- Before the first real customer, ask for a fresh authenticator code to suspend or end a tenant, invite an operator, and change an operator's role (ADR 0018).
  It changes the operator contract, so it gets its own plan.
- Set up the backup schedule so that no backup holding a deleted tenant is kept longer than `BACKUP_RETENTION_DAYS` after the deletion, and that setting is at most 25 (phase 11, ADR 0001 and D11).
  The deletion certificate promises the date `deleted on + BACKUP_RETENTION_DAYS`, and the code cannot make the infrastructure keep it: config refuses a value above 25, and the default is 25.
  Check the real retention of the managed database's backups, and of any copy outside it, against the value set in production.
- Check `S3_EXPORT_TIMEOUT_MS` (default 60000) against the real store: it limits the read of one stored file of up to 25 MiB into the tenant export, and the time also counts the upload of that file's parts to the archive, because the read waits for the writer (phase 11, T16).
  Time one export of a real-size tenant; the build runs inside the sweep pass and logs its time, and a build over 30 seconds is the trigger to move exports to their own loop.
- Put the export prefix in the bucket's lifecycle (phase 11, T19, T23): a rule that expires objects under `exports/` after 35 days, longer than the 30 days from the earliest build on day 1 to the last download on day 30.
  A cancel deletes its export at once, the sweep retries until the file is gone, and a tenant's deletion removes the whole prefix, so the rule is the backstop for a file that nothing names (phase 12).
  Until that deletion, these files still depend on it:
  - a file whose build stored it after its row had let go of the key, and then died, or could not reach the database, before recording it;
  - a file the store completes only after the build gave up on the upload and the discard of its key was already removed;
  - with a second app instance, a file stored while another instance's deletion run was between emptying the tenant's prefix and removing its rows;
  - the file of a `building` row written before each build had its own key, which holds none (only development databases can have one);
  - the archive of an end cancelled before a cancel removed it, which no row names (only development databases can have one).
  The same bucket needs the abort-incomplete-multipart-uploads rule above, which also covers `exports/`, since the export is written as a multipart upload and the deletion run removes objects by prefix but not unfinished uploads.

Decided by the owner on 2026-12-24 (phase 11):
- `REVOKE TEMPORARY ON DATABASE <name> FROM PUBLIC` is not run.
  Migration 0041 holds without it (its functions name their schema and put `pg_temp` last in `search_path`).
- The operator record keeps a deleted tenant's name and domain (in the data of `tenant.created`), and no redaction path is added.
  The record is append-only and is Watheeq's own record of which customer it served.

## 3. Phase details

### Phase 1. Submit to triage

**Goal.**
A requester signs up and submits, and the GC sees the request in the triage queue with a live notice deadline.

**Journeys.**
J2 fully.
J4 step 1 only: the request appears in the GC's queue.
J1 is replaced by an operator seed: one tenant with an email domain, a Tenant-Admin, a GC, two handlers, the default calendar of FR-1.2, and the default SLA table of FR-1.4.

**Endpoints finalised.**
`POST /auth/signup`, `/auth/verify-email`, `/auth/resend-verification`, `/auth/login`, `/auth/logout`.
`GET /me`, `PATCH /me` (language).
`GET /service-types`.
`GET /requests`, `POST /requests` for a requester submitting for themselves.
`GET /requests/{id}` with `clock` for legal and `null` for requesters, and `allowedActions`.
`POST /attachments`.

**Exit criteria.**
- Demo: a new requester on the seeded domain signs up, verifies through the emailed link, submits an urgent contract_review with a PDF at 10:00 on a Sunday, and the GC sees it marked urgent with a notice deadline of 12:00 the same day.
- Demo: a sign-up on `gmail.com` is refused with the contact legal or IT message.
- Rules: every NFR-7 deadline is exact to the minute; another tenant's IDs are never visible or usable.

### Phase 2. Triage decision

**Goal.**
The GC accepts a request with a handler, edits it, or rejects it, and an accepted request gets its SLA deadline.

**Journeys.**
J4 steps 2 to 5.
J8 step 1 (password reset), placed here because a requester who cannot reset goes back to WhatsApp (NFR-9).

**Endpoints finalised.**
`POST /requests/{id}/accept`, `/reject`, `/edit`.
`POST /auth/password-reset/request`, `/auth/password-reset/confirm`.
`GET /users` filtered by role, for the GC's handler picker.
`GET /notifications` for the handler's assignment alert.

**Exit criteria.**
- Demo: the GC downgrades the phase 1 request to normal, accepts it for a handler, and the handler sees it with a 5-working-day deadline while the requester sees the handler's name and no deadline.
- Demo: the reset email link works once and fails the second time.
- Rules: a handler is refused accept, edit, and reject; acceptance without a handler is refused; changing the SLA policy does not move an already accepted deadline.

### Phase 3. Work to closure

**Goal.**
The assigned handler moves a request through its stages and GC approval to closure, with a thread and internal notes.

**Journeys.**
J5 steps 1, 4, and 5.
Approval is by the GC only, the no-section path of FR-5.9; section managers come in phase 8.

**Endpoints finalised.**
`POST /requests/{id}/move`, `/approve`, `/send-back`, `/close`, `/withdraw`.
`GET /requests/{id}/history`.
`GET` and `POST /requests/{id}/messages` for `thread` and `internal_note`.
`GET /attachments/{id}/download-link`.

**Exit criteria.**
- Demo: a litigation_case goes from Assigned to Closed through Judgment straight to Enforcement, closing as completed from Enforcement (litigation has no Approval stage, FR-4.12).
- Demo: on a contract_review, a send-back from Approval returns it to Negotiation, and a second approval closes it.
- Demo: the requester withdraws a draft_contract and sees it closed as withdrawn.
- Rules: every allowed and refused move for all five service types; the requester never receives an internal note from any endpoint.

### Phase 4. Pauses

**Goal.**
A question to the requester or a wait on the court pauses the SLA clock, and an answer or a manual resume restarts it.

**Journeys.**
J5 steps 2 and 3.

**Endpoints finalised.**
`POST /requests/{id}/messages` for `question` and `answer`.
`POST /requests/{id}/court-wait`, `/court-resume`.

**Exit criteria.**
- Demo: with the clock pinned, a handler asks a question on day 2, the requester answers on day 5, and the deadline moves by exactly the paused working time.
- Demo: court wait is offered on a litigation_case and not on a legal_opinion.
- Rules: the NFR-7 pause cases hold on real requests; pausing without a question is impossible.

### Phase 5. Log on behalf and reassign

**Goal.**
Legal logs a request that arrived by email, WhatsApp, call, or correspondence, and the GC reassigns work without touching the clock.

**Journeys.**
J3 fully.
J4 reassignment (FR-4.9, FR-4.10).

**Endpoints finalised.**
`POST /requests` with `onBehalfOf`, channel, and `acceptNow`.
`POST /auth/accept-invite` for prepared requester accounts.
`POST /requests/{id}/reassign`.

**Exit criteria.**
- Demo: a handler logs a contract_review for a new address on the seeded domain; that person accepts the invite and finds the request in their list.
- Demo: the GC logs an investigation; a handler who is not assigned gets `404` for it and does not see it in any list.
- Rules: a handler logging an investigation is refused; after reassignment the old handler gets `404` and the deadline is unchanged.

### Phase 6. Alerts and oversight

**Goal.**
Late work alerts the right person on time, and the GC sees open, at-risk, overdue, and paused work and the workload per handler.

**Journeys.**
J6 for tenants without sections: handler at 70%, GC at breach, GC one working day later, and the two triage alerts.
J7 for the GC.

**Endpoints finalised.**
`GET /oversight` with GC scope.
`GET /requests?queue=paused_requester|paused_court`, moved from phase 4 (phase 4 Q5).
`POST /notifications/{id}/read` moved to phase 2 (phase 2 decision D4), since phase 2 created the first notification.

**Exit criteria.**
- Demo: with the clock pinned and moved forward, one request alerts its handler at 70%, the GC at breach, and the GC again one working day later, each once.
- Demo: the oversight screen over a fixed seed of 20 requests shows the counts written in that seed's description.
- Rules: every alert fires within 5 minutes of its threshold (NFR-8), checked by pinning the time past the threshold; a paused request at 69% does not alert.

### Phase 7. Tenant self-setup

**Goal.**
A tenant configures itself without the operator: email domains, calendar, SLA defaults, users, and roles.

**Journeys.**
J1 fully, except sections.

**Endpoints finalised.**
`/email-domains`, `/calendar`, `/calendar/days`, `/sla-policies`.
`GET /users/{id}`, `POST /users/invitations`, `POST /users/{id}/roles`, `DELETE /users/{id}/roles/{role}`.
`GET /audit-events`.

**Exit criteria.**
- Demo: from a tenant with only a Tenant-Admin, appoint a GC, add a domain, and a requester can submit (FR-1.10).
- Demo: the IT-Admin adds a holiday next week, and the deadline of an open request crossing it moves by one working day.
- Rule: a holiday added mid-request delays the request's next escalation alert by one working day, and an alert already sent is neither sent again nor taken back.
- Rules: an IT-Admin and a Tenant-Admin with no other role get `404` on every request; no tenant role can change or delete an entry in the record of changes (NFR-4).

### Phase 8. Sections

**Goal.**
Sections and their managers work everywhere they matter: visibility, approval, escalation, and a scoped oversight view.

**Journeys.**
J1 sections.
The section manager parts of J5 (approval), J6 (breach alert), and J7 (section oversight).

**Endpoints finalised.**
`/sections` and `/sections/{id}`.
`GET /oversight` with section scope.

**Exit criteria.**
- Demo: a section manager approves a contract_review in their section, is refused one in another section, and gets `404` for an investigation of their own handler.
- Demo: a breach in a section alerts its manager; the same breach on an investigation alerts the GC.
- Rules: nothing a section manager sees includes or counts an investigation; a handler in a second section is refused.

### Phase 9. Account lifecycle and privacy

**Goal.**
People leave, change, and ask for their data to be erased without losing work or leaking data.

**Journeys.**
J8 steps 2 to 6.

**Endpoints finalised.**
`POST /users/{id}/deactivate`, `/reactivate`.
`POST /requests/{id}/change-requester`.
`POST /gc-appointment` for replacing a GC, `/outgoing-gc/end`.
Phase 7 built `POST /gc-appointment` for a tenant's first GC only; while a GC exists it answers 409 `gc_already_appointed`, which phase 9 replaces with the handover to an outgoing GC.
`/erasure-requests`.
`DELETE /requests/{id}`.
The tenant export and deletion at subscription end (FR-8.12b, FR-8.12c) are not built in this phase; they move to the operator API item below (design.md section 4).

**Built earlier, reused here (phase 7 retro).**
- Deactivation moves a handler's open work by calling `handOverOpenWork` (`src/requests/commands/hand-over-open-work.ts`), which `removeRole` already uses.
- `createRequest` reads the GC outside its transaction for `tenant_not_ready`, safe only while a GC cannot disappear; once a GC grant can end, that check moves under a lock.
- `findTenantGcId` exists in `users` and `requests`; the outgoing-GC rule changes both, or moves them to one read.

**From the phase 8 retro.**
- The handover to a new GC decides whether the approvals the new GC inherits send `approval_requested`; today `appointGc` sends none (phase 8 decision D-b, contract 0.17.22).
- Deactivation changes the test roster again, so the test profile update and its `handoff` issue are a task in the phase 9 plan, opened before the slice merges.
- `handOverOpenWork` now also clears the section stamp and notifies the new approver of requests in Approval; deactivation inherits both.

**Exit criteria.**
- Demo: deactivating a handler logs out their open session and their two open requests appear under the GC with the GC alerted.
- Demo: after an erasure, searching the database dump for the person's name and email returns nothing, and their requests still exist.
- Rules: deactivating the active GC or last Tenant-Admin is refused; the outgoing GC is refused every command.

### Operator API, phases 10 to 14

**Goal.**
The operator does tenant-level work through an API with its own sign-in instead of one-off scripts.

**Split (2026-12-20).**
The operator PRD is four phases' worth of work, so it is cut by journey: phase 10 operator access and tenant creation (O1, O2), phase 11 suspend, end, export, and delete (O5, O6), phase 13 billing (O3), phase 14 support (O4).
Phase 12 was added on 2026-12-24 at the owner's decision, to move a tenant's end to the 35-day timeline and stop a stuck deletion ([phases/phase-12.md](phases/phase-12.md)).
Phase 10 comes first because every other part needs an operator who can sign in; phase 11 comes next because a pilot contract may ask to see deletion working.
Plan: [phases/phase-10.md](phases/phase-10.md).

**Phase 13, billing: two kinds of tenant (owner, 2026-12-24).**
- A paid tenant has a contract record.
- A trial tenant is for a potential customer.
- Phase 13 planning settles the trial length, the seat limit, and how a trial ends or converts.
  This qualifies the PRD default "no ready tenant without a contract record" (operator-prd.md, FR-O3.1).

**Moved here from phase 9 (decision Q5 and Q5b, 2026-12-15), built in phase 11.**
- FR-8.12b: the tenant export at subscription end, with every request, thread, attachment, and the record of changes.
- FR-8.12c: tenant deletion within 35 days of the end date, including stored files, with backups expiring within 25 days after (operator-prd.md D11).
- Exit criterion carried from phase 9: the export of a seeded tenant contains every request with its history.
- Tenant deletion needs the database owner user split from the pre-deployment list, and the append-only trigger on `audit_events` has its path: `delete_tenant_audit_events` (migration 0041, replaced in 0043, ADR 0016).
- This phase's pre-deployment steps (backups, export timeout, bucket lifecycle) are on the list in section 2, and its two questions for the owner are decided (section 2).

**First task of phase 10, from the phase 9 retro (2026-12-17).**
- `test/lock-order.test.ts` reads the syntax tree and fails when a command, through any call it makes, locks a request before a user row.
  Why: the users-before-requests order was broken three times (twice in phase 8, once in phase 9); a written rule did not stop it.
- Tenant deletion reuses `test/request-children-schema.test.ts` and the erasure column classification, so a table added later cannot be missed.

**Trigger to plan phase 11 ahead of its turn.**
A pilot contract that asks to see deletion working before signing.

## 4. Dependencies between phases

- Phase 1 comes first because it holds the clock engine, sessions, and the visibility builder that every phase uses.
- Phase 2 needs phase 1's requests; phases 3 to 6 need accepted requests from phase 2.
- Phase 4 needs phase 3's messages and stage rules.
- Phase 5 needs phase 2's accept; it can run in parallel with phase 4 if needed.
- Phase 6 needs phase 4, because escalation and oversight must count pauses correctly.
- Phase 7 needs phase 6, because calendar edits change when escalation alerts fire; no deadline or threshold is stored (phase 6 Q2), so an edit takes effect on the next sweep pass, and phase 7 must prove that alerts already sent stay as they are.
- Phase 8 needs phases 3, 6, and 7: it extends approval, escalation, oversight, and role management.
- Phase 9 needs phases 7 and 8: deactivation and handover touch roles, sections, and open work.

## 5. Assumptions that would change the order

- **No deployment before the first version.**
  If the Saudi provider lacks managed Postgres 18, has a different S3-compatible store, or cannot deliver emails within 2 minutes (NFR-9), it surfaces after phase 9 with no slack.
  If that risk becomes real, a deployment phase moves to right after phase 2.
- **The pilot customer runs without sections.**
  If the pilot department has sections, phase 8 moves before phase 7, because escalation and approval would be wrong for them until it lands.
- **The operator seed is acceptable for setup until phase 7.**
  If a pilot must configure itself earlier, phase 7 moves to right after phase 2.
- **The requester password friction is measured in the pilot, not built around.**
  If early testing shows requesters abandon sign-up, passwordless login (PRD Later list) comes before phase 6.
- **The clock engine passes the NFR-7 set in phase 1.**
  If it does not, phase 1 does not end, and no later phase starts.
