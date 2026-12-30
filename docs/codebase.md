# Watheeq API - Codebase

Side: backend.
Inputs: [design.md](design.md), [decisions/](decisions/).
Status: agreed 2026-11-05.

## 1. Layers and import rules

Decision: [ADR 0011](decisions/0011-layering.md).
Code is grouped by feature, and each feature has the same three roles around a shared pure core.

```
 HTTP (Fastify)        sweep loop        command-line scripts
       │                    │                    │
       ▼                    │                    │
   routes ─────────────────►├◄───────────────────┘
       │                    ▼
       └──────────────► commands ──────► queries ──► Postgres (Kysely)
                            │
                            ▼
                          core   (stages, clock engine, permissions, policies)
                            ╳    imports nothing from Fastify, Kysely, I/O, or real time
```

- `routes` turn HTTP into plain input, call one command or read, and shape the reply; no SQL, no rules.
- `commands` are one function per action; each owns its transaction and knows no HTTP.
- `queries` are plain Kysely functions that take a `db` or transaction; no interfaces over them.
- `core` holds the business rules as pure functions over plain data.
- A feature never imports another feature's `queries`.
- These rules are enforced by a lint rule on imports.

## 2. Request flow

`POST /api/requests/{id}/accept` (`/requests/{id}/accept` in the contract), from the HTTP edge to the database and back.
File names are fixed in section 3.

1. Hooks registered by `app.ts`, in this order.
   The `Origin` check (`platform/http/origin-check.ts`) covers the whole app: a state-changing call with a missing or foreign `Origin` is 403 `origin_not_allowed`, sign-in included.
   Then the session hook of the `/api` scope (`auth/session-hook.ts`) turns the cookie into an `actor` (user, tenant, permissions), or `401`.
   The same lookup reads the tenant's lifecycle facts and refuses every session of a tenant from day 31, counting its end date as day 1; the tenant's access (`open`, `suspended`, `read_only`) rides on the request.
   The read-only gate (`organization/read-only-gate.ts`, ADR 0017) is a `preValidation` hook after it: a call that is not a `GET`, not a public operation, and not marked `x-when-read-only: allowed` in the contract is 409 `tenant_suspended` or `tenant_ended` in a suspended or read-only tenant, before the body is validated.
   Public operations have no session, so sign-up, accepting an invite, verifying an email, and resending judge the tenant they find in their own command.
   `test/tenant-read-only.test.ts` walks every operation of the contract and fails for one it does not classify.
2. Fastify validates `id` and `{ handlerId }` against `acceptRequest` in `openapi.yaml` (ADR 0009) before our code runs.
3. The route calls `acceptRequest({ db, now }, actor, { requestId, handlerId })` and nothing else that decides.
4. The command, in one transaction: finds the request through the visibility builder, checks `canAccept`, checks the stage rule, checks the handler, snapshots `sla_minutes`, updates the request, appends the audit event, the notification, and the outbox email, then commits.
5. The route calls `getRequestDetail(actor, id)`, the same read `GET /requests/{id}` uses, and returns it.

- Commands change state and return nothing, an ID, or an ID with the reference the command allocated; reads answer and change nothing (command-query separation).
  Why: `clock`, its `null` for requesters, and `allowedActions` are built in one function for all thirteen endpoints that return `RequestDetail`.
  `createRequest` returns `{ id, reference }` because the reference is allocated inside its transaction, and reading it back afterwards would be a read outside `visibility.ts`.
- A command never sees `reply`, a status code, or a Fastify type.
  Why: the sweep loop and command-line scripts call the same commands.

The read-only gate (ADR 0017, FR-O5.1, FR-O6.2), one rule for every tenant operation:
- `registerReadOnlyGate` (`organization/read-only-gate.ts`) adds one `preValidation` hook after the session hook.
  In a suspended tenant it refuses with 409 `tenant_suspended`, and in a tenant whose end date has come (read-only through day 30) with 409 `tenant_ended`; a tenant that is both answers `tenant_ended`.
  It runs after 401 and before the body is validated and before any command's 403, 404, or 422, and it writes nothing.
- It lets through a `GET` or `HEAD`, a public operation (no session, so no tenant to read: sign-up, accepting an invite, and the others that judge the tenant they find from an email or a token in their own command), and an operation the contract marks `x-when-read-only: allowed`.
  Everything else is refused, so a new operation that changes something is refused until someone decides.
- `x-when-read-only: allowed` is a mark on an operation in `contracts/openapi.yaml`; its only value is `allowed`, and the contract loader refuses any other value at startup.
  `registerOperation` passes it to the route as `allowedWhenReadOnly`.
  It is on `login`, `logout`, `requestPasswordReset`, `confirmPasswordReset`, `verifyEmail`, and `resendVerification`: the sign-in family FR-O5.1 names.
  `verifyEmail` and `resendVerification` are marked but their commands still judge the tenant: a token of a pending account is 409, and a resend sends nothing.
- From day 31 the session hook itself refuses every session of the tenant and `login` answers 401 `invalid_credentials`; the gate is for the 30 days before.
- The gate is registered only in the `/api` scope, so operator routes are outside it; operator commands judge the tenant through `requireTenantNotClosed` under the tenant row lock (section 7).
- A command already past the gate when a suspension commits finishes (ADR 0017); the rule asks that a suspended tenant cannot change things, not that the two are ordered to the millisecond.
- `test/tenant-read-only.test.ts` walks every operation of `openapi.yaml` for a suspended and for an ended tenant and fails for one it does not classify as a change, a read, or a marked operation.

## 3. Folder structure

```
src/
  server.ts               process entry: config, composition, listen, start sweep
  app.ts                  builds the Fastify app from the parts it is given
  platform/               plumbing with no business words
    config/ db/ http/ contract/ mail/ storage/ time/
  core/                   business rules used by two or more features
    clock-engine/ calendar/ permissions.ts refusal.ts
  sweep/                  the every-minute loop; calls feature commands
  scripts/                command-line entry points (migrate, seed, create-owner), each building its own deps
  auth/ requests/ attachments/ notifications/ oversight/
  organization/ legal-team/ users/ privacy/ audit/
  operators/              operator accounts, sign-in, and sessions (the operator side, ADR 0015 and 0018)
test/                     tests that belong to no single file (tenant isolation, contract replies, demos)
migrations/               plain SQL, applied in order
contracts/openapi.yaml    the tenant contract
contracts/operator.yaml   the operator contract (its own server and session scheme)
```

A feature, using `requests` as the example:

```
requests/
  routes.ts               HTTP edge for every requests operation
  commands/
    accept-request.ts     acceptRequest, named after the operationId
    accept-request.test.ts
  queries.ts              Kysely functions; private to this feature
  request-detail.ts       the shared read behind every RequestDetail reply
  visibility.ts           the visibility builder: tenant filter, then need-to-know (ADR 0003)
  core/                   pure rules only requests use: stages, service types, policies
```

Why: `platform` holds plumbing and `core` holds rules shared by two or more features, so a lint rule can check that `core` imports nothing and `platform` imports no feature.

The operator side (ADR 0018, [operator-design.md](operator-design.md)) uses the same shape, with two differences:
- `operators/` owns the operator tables, sign-in, enrolment, and sessions.
  Its `operator-routes.ts` registers the operator routes, and `organization/operator-routes.ts` registers the tenant routes an operator calls (create, list, read, rename a tenant, change or resend the Tenant-Admin invite).
  Both are named `operator-routes.ts` instead of `routes.ts` because `routes.ts` in `organization` is the tenant side's file.
- Routes are checked against `contracts/operator.yaml`, not `openapi.yaml`.

Path routing ([ADR 0018](decisions/0018-one-origin-split-by-path.md)): one web address serves both sides, and the path picks the side.
`app.ts` registers two Fastify scopes:
- `/api` holds every tenant route, with the tenant session hook and the read-only gate.
- `/op` holds the two operator route files, with the operator session hook.

A route's path in a contract has no prefix; the scope adds it, and a path without a prefix is 404.
The backend owns the prefix, so a proxy forwards it unchanged.
A route registered outside both scopes would have no session check.
`test/route-prefixes.test.ts` reads every route the app registers, leaving out the automatic `HEAD` routes, and proves four things:
- Every route starts with `/api/` or `/op/`.
- The method and path pairs are exactly the built (not planned) operations of the two contracts, tenant ones under `/api` and operator ones under `/op`.
- The public routes are exactly the ten listed by hand in that test, so a new public operation is added there too.
- Every other route answers 401 to a call with no session.
Each session hook is registered in its own scope only, so neither side reads the other's session.
The one `Origin` check covers the whole app and accepts only the origin of `APP_BASE_URL`.
The app does not look at the `Host` header, and it sends no cross-origin (`Access-Control-*`) headers, since no other origin needs to read a reply.

Accounts, sessions, and cookies are separate for the two sides.
The tenant cookie is `watheeq_session` with `Path=/api` (`auth/session-cookie.ts`).
The operator cookie is `watheeq_ops_session` with `Path=/op` and no `Domain` (`operators/session-cookie.ts`), read by `operators/session-hook.ts`.
The cookie paths keep each cookie off the other side's calls, but they do not stop a script injected into a page (ADR 0018, accepted risk).

## 4. Naming and module conventions

- Files are kebab-case; a command file is its `operationId` in kebab-case and exports the camelCase function.
  Why: any contract operation is found without searching.
- No `utils`, `helpers`, `common`, or `shared`; a file or folder is named for what it does.
  Why: a name that admits anything ends up holding everything.
- A rule starts in its feature's `core/` and moves to `src/core/` when a second feature needs it.
- A feature's public surface is its `commands/`, its `core/`, and its read files (`request-detail.ts`, `live-requests.ts`, `visibility.ts`, `section-membership.ts`, `users/tenant-gc.ts`, `operators/operator-input.ts`); `queries.ts` and `routes.ts` are private.
  `operator-input.ts` is the operator email and name check, shared by the first-Owner script, `inviteOperator`, `createTenant` (which names its own operation, so the name's rules are read from the body that carries it), and `changeTenantAdminInvite` (the address check alone, `isOperatorEmail`); it reads the contract, so it cannot sit in `core/`, which imports nothing.
- Only the owning feature writes its tables; any feature may read through the visibility builder.
- `auth` writes a new account and everything made with it (the user row, its invitation, the roles given in that step, as in `createInvitedAccount`); `users` writes every later role change (grant, remove, appoint).
  Why: the account must be created whole in one transaction, and the permission rules for changing roles live in one place.
- Tenant setup (`provisionTenant`) is the one other writer of `users` and `role_grants`, because a tenant must be set up whole in one transaction.
  It writes no section: it calls `legal-team`'s `buildSectionAtSetup` inside its transaction, as `users` calls `change-membership.ts`, so the section rules (who may sit in one) apply to a seed too.
- Messages, pauses, and escalations belong to `requests`, because they change a request's clock and state.
- A unit or integration test sits next to the file it tests, as `<name>.test.ts`; tests spanning features live in `test/`.
  Why: a missing test shows in the folder listing, and a moved file takes its test with it.

## 5. Errors

Why this shape: commands stay free of HTTP, and a refusal halfway through a command rolls back its whole transaction.

- An expected failure is a `Refusal`, thrown by commands and `core`, with a kind, a stable code from the contract, and optional field errors.
- The kind maps to the status in one table in `platform/http`:

| Kind | Status | Example codes |
|---|---|---|
| `bad_request` | 400 | `token_invalid` (a verification or reset link that is unknown, used, or expired) |
| `unauthenticated` | 401 | `unauthenticated` (no session), `invalid_credentials` (wrong email or password at login) |
| `forbidden` | 403 | `forbidden`, `origin_not_allowed` |
| `not_found` | 404 | `not_found` (also for anything the caller may not see) |
| `conflict` | 409 | `invalid_transition`, `not_in_triage`, `self_approval` |
| `too_large` | 413 | `file_too_large` |
| `invalid` | 422 | `validation_failed` with field errors, `domain_not_registered` |
| `rate_limited` | 429 | `too_many_attempts`, with the wait in `Retry-After` |

- Every command refuses in one order: 404 (the caller cannot see it), 409 (wrong state), 403 (not allowed), then the checks that depend on the input: 409 for a conflict the body causes (a target stage the rules refuse, `completed` outside a closing stage), then 422 (input refused after the lock, such as an all-spaces reason).
  The first 409 is the request's state alone ("this action is impossible here, whoever asks"); a 409 that needs the body is judged only for a caller allowed to act.
  Schema 422s come before all of these, because they run before the handler.
- An operation with no target resource (`createRequest`) answers 403 first, then a 409 about the tenant's state (`tenant_not_ready`).
  There is no resource whose state to judge first.
  Why: the caller already reads the stage through `GET /requests/{id}`, so answering 403 first hides nothing, and one order lets the client handle refusals in one place.
- The exception to "404 first": `grantRole`, `removeRole`, `inviteUser`, `appointGc`, and `endOutgoingGc` answer 403 first.
  Their permission depends only on the body or the path (the role, the address's domain), never on the user the call is about.
  `appointGc` has a second 403, the caller being the outgoing GC (whoever she names), and `endOutgoingGc` has the same one (she may not end her own month); each comes right after the permission check, because it needs only the caller, so it too reveals nothing.
  Why: a 403 before any read reveals nothing about whether that user exists or what state they are in.
- `resendInvitation` answers 403 before any read to a caller who may invite nobody, then 404, 409, and 403 for a caller who may not invite this person; the last one depends on the roles the person holds, so it comes after the state.
- `acceptCalendarSuggestion` answers 403, then 404 when the tenant already holds the entry, then 409 when the entry would leave no working day in more than 366 days.
  Why: the permission (`org.manage`) depends only on the caller, and a 403 first hides whether the company holds the entry.
- `decideErasureRequest` answers 403, 404, 409, then 422, and `deactivateUser` and `reactivateUser` answer 403, 404, then 409.
  Why: the permission (`privacy.erasure`, `users.status`) does not depend on the body or on the subject's state, so a 403 first reveals nothing; and `decideErasureRequest` judges the user's state (409) before the body (422), as every command does.
- A body the server cannot read (malformed JSON, wrong content type) is also 400, with the code `bad_request`; Fastify raises it before our code runs, and the error handler answers it from the same table.
- Anything else thrown is a defect: the reply is `500 internal_error` with no detail, and the log holds the stack.
- A database rule that backs a lock is never mapped to a refusal: when a command forgets its row lock and the partial unique index refuses the second open pause, the unique violation (`23505`) answers 500, not 409 `already_paused`.
  Why: the lock is what turns a race into a clean 409; a mapped 409 would hide the missing lock, while a 500 in the logs shows the defect (phase 4).
- Errors are caught in exactly three places: the Fastify error handler, the sweep loop around each item, and the sweep's escalation listing around each tenant's reads.
  Why the third: one tenant's unreadable calendar stopped every tenant's alerts (phase 6).
- Nothing else catches unless it can handle the failure; an expected repeat is handled in SQL (`ON CONFLICT DO NOTHING`), not caught.
  The one exception is `renameSection` (`legal-team/queries.ts`): an `UPDATE` has no `ON CONFLICT`, so it catches the unique violation of the section name index (`23505`, constraint `sections_tenant_name_key`) and nothing else, and answers `section_name_taken`; any other database error escapes as a defect.
- A `Refusal` is logged at `info` with its code and IDs; a defect at `error` with its stack.
- Logs never hold names, emails, or text; a Postgres error's `detail`, which contains row values, is stripped before logging.

## 6. Config and startup

Why this shape: every dependency is a visible parameter, so a test hands in a cloned database and a pinned clock.

- `platform/config` reads `process.env` once, checks every variable, and refuses to start listing all problems together.
- Nothing else reads `process.env`; Biome's `noProcessEnv` rule enforces it.
- `server.ts` is the composition root: it builds `deps = { config, db, now, mail, storage }` and passes it down.
- Routes receive `deps` when registered; commands take the part of `deps` they use as their first argument; the sweep and scripts get the same `deps`.
- Startup order: config, then pool, mailer, storage, and clock, then the app, then listen, then the sweep (skipped when `SWEEP_ENABLED=false`, which a demo test uses to run the pass itself).
- The sweep runs every 60 seconds; `SWEEP_INTERVAL_MS` shortens it in development and test only, for the e2e test profile.
- Migrations never run at boot; they are a deploy step (section 7).
- On `SIGTERM`: stop the sweep, finish in-flight requests, close the pool.
- One origin variable, `APP_BASE_URL`: the web app's address.
  Its origin is the only accepted `Origin`, and every email link is built on that origin, operator links under `/operator`.
  A path in the value is ignored.
  `OPERATOR_SECRET_KEY` is 32 random bytes as base64; config refuses a key of any other length.
  `S3_PUBLIC_ENDPOINT` (optional) is the storage address a browser can reach, used only to sign download links; unset, links use `S3_ENDPOINT`.
  It holds only a scheme, host, and port (a trailing slash is fine); a path, query, or fragment is refused at start.
  A path would become part of the signed address, and every link would answer 404 with nothing in our logs.
  `S3_EXPORT_TIMEOUT_MS` (default 60000, from 1000 to 600000) limits the read of one stored file into the tenant export, and the time also counts the upload of that file's parts to the archive, because the read waits for the writer (backpressure); the 5 second `S3_TIMEOUT_MS` only watches for an idle connection.
  `BACKUP_RETENTION_DAYS` (default 25, from 1 to 25) is the days after a deletion that the last backup holding the tenant expires; the deletion certificate states the deletion date plus it.
- Two database URLs: `DATABASE_URL` is the app's login, a member of `watheeq_app`, and is read by `loadConfig`; `MIGRATION_DATABASE_URL` is the table owner, is read only by `loadMigrationConfig` for `pnpm db:migrate`, and is never in the running app's environment (section 7, ADR 0016).
  `compose/init-roles.sql` creates the member login only on an empty data volume, so an existing dev database needs `pnpm infra:reset` once.
- Secrets are environment variables only: a git-ignored `.env` locally, injected by the host in production; `.env.example` lists every variable without real values.
- `NODE_ENV` is a safety guard only (a pinned clock is allowed only when it is `development` or `test`), never a switch for behavior; each behavior that differs gets its own named variable.

## 7. Data access and migrations

Why this shape: the transaction boundary is the action, and it is written where the action is.

- A command opens one transaction with `db.transaction().execute(async (tx) => ...)` and passes `tx` to every query it calls.
- Query functions take one `db` parameter that is either the pool or a transaction; they never open a transaction themselves.
- Reads such as `getRequestDetail` use `db` directly.
- A command that changes a request loads it with `SELECT ... FOR NO KEY UPDATE` (`findVisibleRequestForUpdate`), so two people acting at once cannot overwrite each other (lost update).
- A write that depends on something read before a slow step re-checks it inside the write itself, so a change committed during that step is seen (time of check to time of use).
  Example: login checks the password for a quarter second, then creates the session only `WHERE password_hash = <the hash it checked>`, reading the user row `FOR SHARE`, so a reset in progress makes it wait (phase 2).
- A call to an outside service made while holding a lock or a transaction has a timeout that throws: S3 calls fail after 5 seconds (`S3_TIMEOUT_MS`, with `throwOnRequestTimeout`, since the SDK's request timeout only warns without it), SMTP after 10.
  Why: the sweep deletes a stored file under a row lock, a transaction, and the sweep lock, and a hung store would hold all three forever (phase 4 T10).
- Every write of the calendar (`addCalendarDay`, `updateCalendarDay`, `removeCalendarDay`, `changeCalendarDayYear`, `resetCalendarDayYear`, `acceptCalendarSuggestion`, `updateCalendar`) locks the tenant's `working_calendars` row `FOR NO KEY UPDATE` before it writes, and judges only on what it reads after that lock.
  Update, remove, change a year and put back also read once before it, without a lock, only to refuse early, and read and judge again under it.
  `updateCalendar` reads the entries only when a work day is taken away.
  None locks another row explicitly, and the only other row locks are those its own writes and their foreign keys take.
- Lock order: users before requests for every command that can wait for a request while holding a user row.
  `changeRequester` and `reassignRequest` read the request unlocked, take the new person's user row first (`FOR SHARE`), then wait for the request lock and judge again on the locked row.
  `acceptRequest` still locks the request first and then reads the handler's user row; it cannot circle, because every transaction holding a user row `FOR NO KEY UPDATE` (`appointGc`, `removeRole`, `deactivateUser`, `grantRole`) waits only for requests in state `open` or claims with `SKIP LOCKED`, and accept holds a request in `waiting_triage`.
  A command that starts from a user or a section (`removeRole`, `updateSection`) claims requests with `FOR NO KEY UPDATE SKIP LOCKED` and accepts missing the ones another command holds.
  `deleteSection` does wait for requests: `clearSectionStampsOf` locks them in ID order without `SKIP LOCKED`, before it locks the section, and it holds no user row.
  The handover (`handOverOpenWork`) waits only for the user's own open requests, in ID order.
  The rule is enforced by `test/lock-order.test.ts`: it reads the syntax tree of `src/`, orders each function's row locks and calls by source position, follows every call (import aliases and local closures resolved by the compiler), and fails when a `commands/` function or the sweep locks a request before a user row.
  A locking query whose table the test cannot read from its own query goes in the test's `PLACED` list with its table; a command that truly cannot circle goes in `EXCEPTIONS` with its reason (`acceptRequest`, and `reassignRequest`, whose second pass re-reads a user row it already holds); an entry that matches nothing fails the test.
  Its limits: a lock taken through a callback, a function passed as a value, or a method on an object is invisible to it, a lock in a branch counts as taken, and `SKIP LOCKED` is read only when chained right after the lock.
  So a new lock still needs a reviewer who knows this rule.
  Why: phase 8's approver snapshot locked requests after a user row and deadlocked with a command holding the request (slice D1 review); phase 9's slice D review moved `changeRequester` and `reassignRequest` to the user-first order for the same reason.
- The GC handover (`appointGc` while a GC exists) locks user rows first, in ID order (the appointee and the current GC), then the GC grant rows, then hands over the old GC's open requests (the one allowed wait on a user's own requests, in ID order), then claims inherited approvals with `FOR NO KEY UPDATE SKIP LOCKED`.
  The order is users, then the GC grant, then requests, for every command that touches the GC grant: `createRequest` keeps its early pool read for the refusal order (403, then `tenant_not_ready`, then 422) and re-checks inside its transaction, after every read that locks a user row and before the reference counter and `insertRequest`, with `lockLiveGcGrant`, the live `gc` grant row `FOR KEY SHARE`; no grant is 409 `tenant_not_ready` and nothing is written.
  `handOverOpenWork` takes the same lock before it locks the requests, so a leaver's work never lands on an outgoing GC who is read-only.
  `lockLiveGcGrant` reads twice when the first read finds nothing: under READ COMMITTED a read that waited for a handover skips the deleted old grant and cannot see the new one, and a new statement sees it.
  Why: taking the grant before the user rows would deadlock with a log-and-accept naming the old GC as handler.
- Deactivation and erasure lock the user row, then (through `handOverOpenWork`) the GC grant `FOR KEY SHARE`, then the user's own open requests.
  Carrying out an erasure (`decideErasureRequest`) locks the user row and nothing after it: the person is already not active, so there is no work to hand over, and the clearing touches only the person's own links, rate-limit rows with `SKIP LOCKED`, and their messages and attachment names.
  A call that turns a link into a change on an account locks the user row before it takes its link, the order deactivation takes them in; the other order meets it in a circle.
  The calls: `acceptInvite`, `verifyEmail`, and `confirmPasswordReset` (each finds the link's owner without a lock, locks the user, then takes the link), sign-up on an unfinished address and on a pending one, `requestPasswordReset`, and `resendVerification`.
  `resendInvitation` replaces the link under the same user row lock and reads the person's roles after it, so an accept, a deactivation, or a role change is seen.
  The resend-slot callers (`resendVerification`, `requestPasswordReset`, sign-up) take the email's advisory lock and prune old `verification_resends` rows before the user row, so a clearing must never wait on those rows: it deletes resend and login-failure rows with `id IN (SELECT ... FOR UPDATE SKIP LOCKED)` (a skipped row is one a prune is already deleting).
  Sign-up spends its slot only after it has locked the user row and judged the account (`checkResendSlot`, then `insertResend`), so a row cleared meanwhile costs the address nothing.
  An active user's tenant-admin guard counts only active admins, in a second statement after the grant locks.
  `deleteRequest` locks the request `FOR UPDATE` (it removes the row), then deletes children; `changeRequester` and `reassignRequest` read the request without a lock, take the new requester's or handler's user row `FOR SHARE`, and only then lock the request `FOR NO KEY UPDATE` and judge again on the locked row: users before requests, so the GC handover (which holds the appointee's user row and waits for the old GC's requests) never meets them in a circle.
- Operator lock order: the operator row (`FOR NO KEY UPDATE`), then its link, then its sessions.
  The callers: `finishOperatorEnrolment` (`lockOperatorStatus`), `deactivateOperator` (`lockOwnerCommandRows`), `resetOperatorFactor` (`lockOperatorRows`), and sign-in, which takes the operator row through its step write (`useOperatorStep`) and then starts the session.
  A call that turns a link into a change on an operator locks the row before it takes the link, the order deactivation takes them in; the other order meets it in a circle.
- Tenant row lock order: after the caller's operator row, before any user row.
  `suspendTenant`, `resumeTenant`, `renameTenant`, `setTenantContacts`, `setTenantEndDate`, and `cancelTenantEnd` lock the tenant row `FOR NO KEY UPDATE` (`findTenantRowForUpdate`); `resendTenantAdminInvite` and `changeTenantAdminInvite` lock it `FOR SHARE` (`requireTenantCanAcceptInvite`), so a suspension in flight finishes before they judge and a later one waits for them.
  The export build's claim (`buildTenantExport`) also locks it `FOR SHARE`, before it writes the export row, and builds only if the tenant still ends on that date and is not deleted, so a cancel or a deletion never leaves a row for a date that is gone.
  User rows come after the tenant row (the invite fixes lock the Tenant-Admin's user row last), and nothing that holds a user row locks a tenant row.
  `acceptInvite` reads the tenant's state without a lock (`findTenantAccess`, before it locks the user row), so it never waits for a tenant row: it can accept just before a suspension commits, and the suspension then holds a tenant whose invite is already accepted.
  `test/lock-order.test.ts` enforces the second half: it places locks on `tenants` as its own kind and fails when a `commands/` function locks a user row before a tenant row.
  It cannot see the operator row (the table `operators` is not one of its kinds), so "operator row first" is a rule for the reviewer.
  Why: the invite fixes and a suspension queue on the tenant row, and a user row held first would let an accept or an erasure sit between them in a circle.
- The deletion run (`deleteTenantData`, phase 11 T19) locks the tenant row `FOR NO KEY UPDATE` and then deletes requests before users, since the foreign keys have no cascade; this is against the rule that user rows come before requests.
  It cannot circle only while three things hold: no tenant session or sign-in can run, because the session hook refuses every session from day 31; no operator command touches the tenant's rows, because every operator command that changes a tenant calls `requireTenantNotClosed` under the tenant row lock and answers 409 `invalid_transition` for a deleting or deleted tenant (day 31 by the app clock or the database's date, or the run's mark); and no other sweep step touches the tenant's rows, because the sweep runs its steps one after another under one advisory lock, and they skip quiet tenants, except the removal of discarded exports, which touches only `tenant_export_discards`.
  A caller of `deleteTenantData` outside the sweep, or a path that lets a tenant's person write after day 31, breaks it.
  It is not listed in `EXCEPTIONS` of `test/lock-order.test.ts`: the test reads explicit row locks, the run takes none on users or requests beyond its own deletes, so an entry would match nothing and fail the test (stale exception).
  Its first step is a short transaction that locks the tenant row, re-checks the due rule on the database clock, and adds one to `deletion_attempts`; `cancelTenantEnd` and `setTenantEndDate` take the same lock and refuse (`requireDeletionNotStarted`) on that mark or on the same rule, so an operator's cancel can never commit after the run has judged.
  The same transaction opens the run's record in `tenant_deletion_runs`, and a partial unique index refuses a second open one.
  The run deletes the stored files first, outside the transaction, with 5 second calls (`deleteObjectsWithPrefix`): a failed store leaves every row for the retry.
  The success closes the record in the transaction that marks the tenant deleted; `recordDeletionFailure` closes it as failed under the same tenant row lock, or counts and records a run that never began, with the next retry, the alert, and the stop in one transaction.
  The sweep records every open record as a failure in a step just before its deletion step, which is right only while no run can happen outside the sweep's advisory lock.
  Operators read the records through `listTenantDeletionRuns` (`organization/list-tenant-deletion-runs.ts`), newest first by start time and then ID.
  When a failed deletion is retried and when it stops, with the engineer's steps after a stop, is in operator-design.md section 6.
- Every table with a `tenant_id` is on exactly one of two lists, so a table added later cannot be forgotten by the deletion run.
  `TENANT_DATA_TABLES` (`organization/commands/delete-tenant-data.ts`) is the tables the run empties of the tenant's rows, children before parents, because no foreign key cascades; `audit_events` goes through `delete_tenant_audit_events` (ADR 0016) and never a direct delete.
  The kept list, `TENANT_KEPT_TABLES` (`test/support/tenant-kept-tables.ts`), is what survives deletion on purpose: `tenants` (the tombstone), `customer_contacts`, `contact_outbox_emails`, `tenant_suspensions`, `tenant_deletion_runs`, and `operator_events`.
  It lives with the tests because `test/operator-record-writer.test.ts` allows only three files of `src/` to name the operator record's table.
  `test/tenant-deletion-schema.test.ts` reads the database's own columns and foreign keys to `tenants` and fails when a table is on neither list, or on a list without being tied to a tenant; so a new tenant table is not done until its migration's author puts it on one list.
  `delete-tenant-data.test.ts` then walks every text column (`test/support/column-walk.ts`), leaving out the `company_record` columns of `ERASURE_COLUMNS` and `operator_events.data`, and proves nothing of the tenant's people, request text, file names, or domain is left; the phase 11 demo walks the `company_record` columns too.
- Owner commands (`deactivateOperator`, `changeOperatorRole`) take one statement, `lockOwnerCommandRows`: the caller's row, the target row, and every Owner row `FOR NO KEY UPDATE`, in ID order, and judge "last active Owner" on the rows it returns.
  Locking the target first and the Owner rows after would put two Owners acting on each other in a circle (each holds its target and waits for the other's), so the target is not locked on its own when it may be an Owner.
- Every operator command re-judges its caller on the row it locked (`requireActorStillOwner`), because the session hook read the caller before the command waited for its locks: a caller no longer `active` is 401, one still `active` but no longer an Owner is 403.
  `createTenant` (an operator command in `organization`) locks the caller's row alone through `operators/commands/lock-operator-caller.ts`, judging the permission `manage_tenants` (Owner and Support), then only inserts: the tenant, its domain, and the Tenant-Admin are new rows, so it waits only on the unique keys of `email_domains` and `users`, which no transaction here holds before the operator row.
  `resetOperatorFactor` locks the caller and the target in one `ORDER BY id` statement (`lockOperatorRows`) and `inviteOperator` locks the caller alone; never take the caller `FOR SHARE` before an Owner command's statement, which deadlocks against it.
- One GC read: `findTenantGcId` and `lockLiveGcGrant` live in `users/tenant-gc.ts`, a public read file of `users`, so the outgoing-GC rule is one query and every caller imports it.
- A row lock taken through a `WHERE` on a column that changes (`stage_key = 'approval'`) does not wait for a row about to match: Postgres checks the row's visible version and skips it, so such a lock cannot guard against a concurrent move into the set.
- A clean-up of rows shared by unrelated callers (old rate-limit counts) deletes with `FOR UPDATE SKIP LOCKED`, so a caller never waits on rows another caller is already removing, and its own count filters by time instead of trusting the clean-up.
- Every query function takes `tenantId` as a required parameter; request reads go through `requests/visibility.ts`; composite foreign keys refuse cross-tenant links.
  The exception is the sweep's listings (due emails, stale uploads, escalation candidates, discarded exports): they read every tenant with no actor, and each later read and write is scoped to the row's tenant.
- A list filtered by a stored value (the paused queues) filters and pages in SQL; a list ordered or filtered by a derived clock value (`triage` by notice deadline, `at_risk` and `overdue` by `clockStatusOf`) reads the whole visible set, derives the value, and pages in the app with a keyset cursor.
  Why: the database cannot filter on a status it does not store, and the oversight figures count the same set with the same classifier, so a figure and its list never drift.
  `awaiting_my_approval` is filtered and paged in the app too: the database narrows to open requests in Approval, and `canApprove` keeps the rows the caller may act on.
  Why: the list uses the same rule as `allowedActions`, so the two cannot differ.
- Queries return plain typed rows; table types are generated into `platform/db/schema.ts` by `kysely-codegen` from the migrated database (`pnpm db:types`), and the file is committed.
  A test regenerates it in check-only mode against a fresh migrated copy, so a stale file fails `pnpm check`.
- A type narrower than the column (`text[]` holding weekdays, `text` holding an enum) is made by a check in `core` at the read, such as `toWeekdays`, never by a codegen column override.
  Why: an override is a label the database never checks, so a bad row would flow into the clock engine typed as valid; a check fails at the boundary.
- Columns stay snake_case in SQL and in TypeScript, with no case-converting plugin.
  Why: a query reads the same as the SQL it runs, and the contract's camelCase is built once in the read files that shape replies.
- Every tenant table's primary key is `(tenant_id, id)`, the target of every composite foreign key; IDs default to `uuidv7()`.
- Time columns have no default; commands pass every instant from `now()`.
  Why: a pinned clock and the database's real time never mix in one row.
- All time comes from `now()`, with one named exception: a download or export link is signed at the real time (`platform/storage/download-link.ts`), while its `expiresAt` follows `now()`.
  Why: storage judges the link by its own real clock, so a link signed at a pinned instant is refused.
- Fixed vocabularies are Postgres enum types, except in arrays: node-pg parses arrays of built-in types only, so an array column is `text[]` with a check.
- A `date` column reads as `YYYY-MM-DD` text (`platform/db/db.ts`), never a `Date`, since a calendar date has no time zone.
- Migrations are plain `migrations/NNNN_name.sql`, forward only, each in its own transaction, with a checksum that refuses an applied file that changed, under an advisory lock.
- `pnpm db:migrate` connects with `MIGRATION_DATABASE_URL`, the owner of the tables (only `loadMigrationConfig` reads it); the app's `DATABASE_URL` is for a member of `watheeq_app`, whose grants migration 0037 sets and default privileges extend to later tables (ADR 0016).
- A `SECURITY DEFINER` function (one that runs with its owner's rights, not the caller's) sets `search_path = pg_catalog, public, pg_temp`, schema-qualifies every table and function, and re-checks every precondition from rows it locks, never from caller-supplied values.
  Why: in phase 11 such a function was bypassed twice before merge, once by a temporary table that shadowed a name and once by a backdated date it trusted.
- `pnpm db:migrate` runs as a deploy step before new code starts; a change that removes or renames is split into expand, then contract, across deploys.

## 8. Testing

Why this shape: each layer is proven where it lives, so a failing test points at the layer that broke.

| Level | What | Where | Runs against |
|---|---|---|---|
| Unit | `core` rules: NFR-7 deadline table, policy table (action × role × relationship), stage rules | next to the file | nothing; pure functions |
| Integration | each command: one test per outcome; success writes every row, each refusal leaves none | next to the command | a cloned Postgres, pinned clock |
| Route | happy path validated against the contract, status and code mapping | next to `routes.ts` | `app.inject()`, cloned Postgres |
| Cross-feature | NFR-3 cross-tenant sweep over every operation; phase demos end to end | `test/` | a listening server, Postgres, Mailpit, S3 |

- No mocks: Postgres, Mailpit, and the S3 store all run locally, and the database rules only exist in a real database.
- Tests run on their own Postgres server, compose service `db-test`, whose data lives in memory (tmpfs); the dev database `db` never holds a test database.
  Why: on a disk volume, another program flooding the disk stalled `CREATE DATABASE` for up to 57 s and `DROP DATABASE` for 20 s, so every file's hook passed its 10 s limit at once (bugfix, 2026-12-02); in memory, nothing waits on the disk.
  Mailpit keeps its mail in memory too (`tmpfs` on its `/tmp`), since tests waiting for an email timed out behind the same flood; S3 (SeaweedFS) still writes to disk, because dev uploads share its server (see phase-5.notes.md).
- A test that compares two HTTP replies for sameness leaves out the headers that vary by time (`date`), and a comment there says why.
  Why: Node's `date` header changes each second, so a comparison of the whole header sets fails at random (phase 11).
- Tests seed a tenant's end window through the named helpers of `test/support/tenant-lifecycle.ts`, and their titles and comments name a day by its role, never by a number the rule can move.
  Those numbers are the reminder's first day, the last read-only day, the deletion day, and days counted from them; day 1 is always the end date.
  The exceptions are the hand-written tables of `src/organization/core/tenant-lifecycle.test.ts` and `test/audit-deletion-path.test.ts`, the closing-day block of `test/tenant-read-only.test.ts` (`the day an ended tenant closes`: session, sign-in, and `/me` at the boundary), whose dates and instants are all written by hand, a phase demo that asserts the owner's timeline, and `test/end-timeline-existing-data.test.ts`, whose literal day offsets are old data that must not move with the rule (tenants ended before phase 12).
  Why: phase 11 spread the day numbers through about 20 test files, so a change of the rule had to touch each one.
- Commands write outbox rows instead of sending mail, so only the sweep's sender test touches Mailpit.
- Determinism: `now` is always pinned, each test file gets its own cloned database, every list query has `ORDER BY`, and no test sleeps.
  The one exception is a test of a command that also reads the database's own date (`tenant_deletion_due(ends_on, now())`, which no test can pin): each case reads the database's Riyadh date with `liveDay(db)` (`test/support/deps.ts`; `useLiveDay` does it before every case), pins `now` to that day's 09:00Z instant, and sets end dates relative to its date.
  The remaining window is one case, not one file: only a case that straddles Riyadh midnight (21:00 UTC) can disagree with itself.
  Why: the database's `now()` cannot be pinned, so a clock pinned weeks back made every end date set in the test long past the deletion day by the database's reckoning, and the database refused it or called the tenant due.
  The rule for such a test: set the end date to `day.date` or later, never read the clock once at import, and move the app clock by offsets from `day.instant` to reach the reminder's first day or the last read-only day; a past or due end date is seeded as the owner (the end-date trigger exempts it), and the sweep then deletes that tenant, so a test that wants a tenant to live keeps it away from its deletion day by the database's date.
  A test may fetch a signed link (a download or an export) with the app clock pinned to any instant, because links are signed at the real time (section 7).
  Only a test passes `signDownloadLink` another signing time, for example to get a link that has already expired.
- A test judges only the state it created: it filters by its own tenant, user, or storage prefix, and never asserts on a whole shared resource.
  Test files run in parallel and share Mailpit and the test bucket, and Mailpit outlives every run, so a check over "everything" fails at random or forever once a killed run leaves something behind (phase 2 T3: one leftover upload failed 167 runs in a row).
- Tests upload into their own bucket, `watheeq-test`, never the dev bucket `watheeq-attachments` (issue #29: tests filled the dev bucket with 8.8 GB in 2.5 weeks).
  Compose creates both buckets, because the app's S3 key cannot create buckets, as in production.
  Global setup empties the test bucket at the start of each run, inside the run lock, which also clears what a killed run left.
- Where tests run: VS Code starts with the hard limit "Max realtime timeout" at 0, and everything launched from it inherits it; under that limit the kernel kills a test worker with SIGKILL about once in 15 full runs (phase 2 T3).
  Run full runs and loops from a terminal not started by VS Code; from inside VS Code, start them with `systemd-run --user` so they inherit systemd's limits instead.
  If a worker dies with SIGKILL, check `grep 'realtime timeout' /proc/self/limits` before suspecting the code.
- Shared setup lives in `test/support/`: the database clone, the contract response validator, and builders such as `makeTenant()`.
  `demo-server.ts` runs a listening server for the phase demos: `browser()` for a tenant user (it adds `/api` to the contract's path), `operatorBrowser()` for an operator (it adds `/op` and checks each reply against `operator.yaml`), and `runScript()` for the `src/scripts/` scripts.
- Tests run as the app: `useTestDatabase().url` and `useTestDeps().deps.db` connect as `watheeq_member`, a member of `watheeq_app`, so a missing grant fails in the suite.
  `ownerUrl` (and `ownerDb` on `useTestDeps`) is the table owner, for what a member cannot do: creating the database's own schema, renaming a table, adding a trigger, and `clearOperators`, which lifts the append-only trigger of `operator_events`.
  A test that needs the owner says why at the call; no test gets `UPDATE` or `DELETE` on `audit_events` or `operator_events` for the app.
- Tests hash every password at a cheap scrypt cost (2^10, about 1 ms) instead of production's 2^17 (about 230 ms): `testDeps` sets `PASSWORD_LOG2_N=10`, which the commands use for new hashes and for the dummy a missing account is checked against, and test users share one hash at that cost.
  One setting for both keeps the dummy at the cost of real hashes, so a missing email never answers faster than a real one; config refuses the setting outside development and test.
  Why: at full cost, five logins as a missing email took 1.2 s quietly and over 5 s beside the frontend's suite (bugfix, 2026-12-02).
  The phase demos still run at full cost, as the owner would, and get a 30 s per-test timeout for that (`DEMO_TEST_TIMEOUT`).
- A race test must fail with only this command's guard removed: a mutation check names the guard and the file it lives in, and a function another command shares proves nothing about this one.
  Why: phase 5's reassign test passed with the lock removed from `findVisibleRequestForUpdate`, because the move's own lock was the one under test, and an earlier lock can hide a missing one (phases 3 and 5).
- `test/lock-strength.test.ts` fails on any `FOR UPDATE` or `.forUpdate()` in `src/` that is not on its allowlist (no foreign key points at the table, the write removes the row, or a `SKIP LOCKED` clean-up), and on an allowlist entry that matches nothing.
  Why: the rule "`FOR NO KEY UPDATE` on referenced rows" was broken in phase 7 and again in phase 8, so it became a test.
- One command: `pnpm check` runs typecheck, lint, and every test, with the stack up first (`pnpm infra:up`).
- Two vitest projects: `unit` runs every `core` test with no global setup, so `pnpm vitest run --project unit` works with the stack down; `integration` runs the rest after building the template database.
- The e2e test profile (`compose.e2e.yaml`, [test-profile.md](test-profile.md), ADR 0012) is what the frontend's end-to-end suite runs against.
  Its promises are checked over HTTP by `test/profile/check-profile.ts` in CI (job `e2e-profile`), not by vitest, because it needs the profile running instead of the dev stack.
  A change to `seed:demo`, the pinned instant, the ports, or the deadline rules can break that check: update the page and the check together, and announce it to the frontend with a `handoff` issue.

## 9. Adding a new endpoint

- [ ] Contract: the operation in `openapi.yaml` with `operationId`, input, responses, and refusal codes, marked `x-status: planned` until it is built; a `handoff` issue for the new contract version.
- [ ] Remove the operation's `x-status: planned` in the PR that builds it, and bump the contract's patch version; that is how the frontend learns it is live, so no issue is needed.
- [ ] A value added to a list a client reads (an event action, a field code, a refusal code, an enum value) is a minor bump and needs a `handoff` issue, even when it rides with an operation going live.
  Why: phase 10 counted these as patches twice, and operator contract 0.2.0 to 0.4.0 reached the frontend only at the retro (watheeq-front #69).
- [ ] Migration, only if data changes: `migrations/NNNN_*.sql`, `pnpm db:migrate`, `pnpm db:types`.
- [ ] A tenant operation that is not a `GET` and changes something needs no mark: the read-only gate refuses it in a suspended or read-only tenant.
  Mark `x-when-read-only: allowed` only for one that must still answer there (section 2); `test/tenant-read-only.test.ts` fails until the operation is classified in its walk.
- [ ] A migration that adds a table with a `tenant_id` puts it on `TENANT_DATA_TABLES` or the kept list (section 7).
- [ ] Rule: the policy (`can<Action>`) and any stage rule in the feature's `core/`, with a row in the policy table test.
- [ ] Queries: new SQL in the feature's `queries.ts`, `tenantId` required.
- [ ] Command: `commands/<operation-id>.ts` with one integration test per outcome.
- [ ] Route: one entry in `routes.ts` registered by `operationId`, with its route test.
      The path in the contract has no prefix.
      A new route file is registered in `app.ts` inside the `/api` or the `/op` scope, never outside them (section 3).
- [ ] `pnpm check` passes.

Three steps are enforced by tests instead of memory:
- the NFR-3 sweep fails if any contract operation lacks a cross-tenant case;
- a coverage test fails if a contract operation has no route and is not marked `x-status: planned`, or has a route and still is;
- a test fails if `allowedActions` names an action without a live route, or a request command has no entry in the action map.
- `test/tenant-read-only.test.ts` fails for a tenant operation the read-only gate walk does not classify, and `test/tenant-deletion-schema.test.ts` fails for a table with a `tenant_id` on neither deletion list.

## 10. Scaffold list

Moves of the existing code:
- [x] `src/clock.ts` → `src/platform/time/now.ts` (`Now`, `systemNow`, `fixedNow`); reading `WATHEEQ_NOW` moves into config.
- [x] `src/problem.ts` → `src/platform/http/problem.ts`; `HttpProblem` is replaced by `Refusal`.
- [x] Error handling and the log serializer in `src/app.ts` → `src/platform/http/error-handler.ts` and `logging.ts`; `app.ts` only assembles.
- [x] `src/contract/*` → `src/platform/contract/` (loader, field errors, `registerOperation`).
- [x] `src/db/migrate.ts` → `src/platform/db/migrate.ts`; `migrate-cli.ts` → `src/scripts/migrate.ts`.
- [x] `src/storage/s3.ts` → `src/platform/storage/s3.ts`.
- [x] `src/test/*` → `test/support/`, each test moving with its file.

New starter files:
- [x] `src/platform/config/config.ts`: reads and checks every variable once; the only reader of `process.env`.
- [x] `src/platform/db/db.ts`: builds Kysely from config; `schema.ts` generated by `kysely-codegen` (`pnpm db:types`).
- [x] `src/core/refusal.ts`: `Refusal` with kind, code, and field errors; pure, so `core` may throw it.
- [x] `src/core/permissions.ts`: the role-to-permission map of ADR 0008.
- [x] `src/sweep/sweep.ts`: start and stop, one pass under an advisory lock; each pass fires due escalations, deletes the one tenant whose deletion is due, sends due tenant and operator emails, builds one tenant export, queues the export notices and the deletion reminders, sends due customer-contact emails, removes up to 20 discarded export files (stopping at the first store call that gets no answer), then deletes dead sessions, login counters past their window, old contact emails, and unlinked uploads older than 24 hours with their stored file.
- [x] `src/scripts/`: command-line entry points (migrate, seed), each building its own `deps`.
- [x] `biome.json`: import rules for `core`, `platform`, and private feature files, plus `noProcessEnv` outside config; if Biome cannot express a rule, an import-scanning test does.
- [x] `test/contract-coverage.test.ts` and `test/tenant-isolation.test.ts`, empty-safe until the first feature.
- [x] `CLAUDE.md` links this file.

## 11. Glossary

- Layering: grouping code by what it may know, with rules on who imports whom.
- Dependencies point inward: business rules import nothing; HTTP and storage call into them.
- Functional core, imperative shell: pure rules in the middle, code with side effects around them.
- Use case: one action from start to finish; here a command.
- Repository: named functions that fetch and save rows; here `queries.ts`, with no interface.
- Boundary leak: knowledge of one layer showing up in another, such as a status code in a command.
- Ports and adapters (hexagonal): interfaces in the core for every outside system; rejected as protection against swaps we ruled out.
- Command-query separation: a function either changes state or answers, never both.
- CQRS: separate read and write models; rejected, built for very uneven read and write loads.
- Cohesion: things in one folder change for the same reason.
- Coupling: how many other folders change when one does.
- Naming by intent: a name that says what the code does, so it admits only code that does that.
- Expected failure versus defect: the system correctly saying no, versus the code being wrong.
- Dependency injection: handing a function what it needs as parameters instead of letting it grab globals.
- Composition root: the one place that builds the real parts and hands them down; here `server.ts`.
- Build once, configure per environment: the tested build runs everywhere, and only config values differ.
- Transaction boundary: where a group of writes that succeed or fail together begins and ends; here the command.
- Lost update: two transactions read the same row and the second write silently replaces the first; prevented with `SELECT ... FOR NO KEY UPDATE`.
- Time of check to time of use (TOCTOU): a decision made on a value that changed before the action that relied on it; prevented by putting the check inside the write.
- `SKIP LOCKED`: a row lock option that passes over rows another transaction holds instead of waiting for them.
- Forward-only migrations: a mistake is fixed by a new migration, never by running one backwards.
- Expand and contract: add the new shape, move the code, remove the old shape in a later deploy.
- Test pyramid: many fast precise tests, fewer real-infrastructure tests, a handful end to end.
- Mock: a stand-in that answers what you told it; safe only at boundaries you do not own and cannot run.
- Deterministic test: the same result on every run and machine.
- Shotgun surgery: one change forcing small edits across many files.
