# E2E test profile

The backend in a known state for the frontend's end-to-end suite: a pinned clock, a seeded tenant, a mail sink, one start command.
The backend owns it like the contract (ADR 0012): the frontend relies only on what this page promises, never on how the backend starts, migrates, or seeds.
Requested in issue #21.

## Start and stop

```
docker compose -f compose.e2e.yaml up --build --wait
docker compose -f compose.e2e.yaml down
```

`up --wait` returns once the API answers, and exits non-zero if the database migration or the seed failed.
The first build takes about a minute; later starts take about 10 seconds.

## Version

The profile is versioned by the backend commit, the same SHA the frontend records as `contract_sha` in `.product-sync`.
Check out this repo at that commit and start the profile from it; contract and profile then always match.
Any change to a promise on this page is recorded under "Changes" below and announced with a `handoff` issue on the frontend repo, like a contract bump.

## Fresh on every start

Every start begins with an empty database and empty storage, then migrates and seeds.
This holds for `down` then `up` and for `stop` then `up` alike.
The suite may rely on it: nothing from an earlier run is left.

Why it matters: the clock stands still, so time windows never empty.
Five wrong passwords lock an account, and with a frozen clock that lock would never expire if the data survived a restart.

## Addresses

| What | Address | Override |
|---|---|---|
| API | `http://localhost:3000`, every tenant path under `/api/` | `E2E_API_PORT` |
| Mailpit web UI and API | `http://127.0.0.1:58125` | `E2E_MAIL_PORT` |
| Storage, only for opening download links | `http://127.0.0.1:58433` | `E2E_S3_PORT` |
| Frontend origin the API accepts | `http://localhost:5173` | `E2E_APP_BASE_URL` |

- Everything is published on the loopback addresses only: 127.0.0.1, and for the API also `[::1]`, so the name `localhost` works whichever address a client tries first.
- Paths on this page are the contract's paths, and each is called under `/api`: `GET /me` is `http://localhost:3000/api/me`.
  A path without a prefix is 404 `not_found` ([ADR 0018](decisions/0018-one-origin-split-by-path.md)).
- Any `Host` header works, so `127.0.0.1:3000` answers like `localhost:3000`, and a proxy may set `changeOrigin` either way.
- The session cookie has `Path=/api`, so the browser must call the API under `/api` on the frontend's origin too.
- The operator side answers under `/op`, but the profile does not support it yet: it seeds no operator account, so nobody can sign in there, and this page promises nothing about `/op` or operator emails.
- Postgres and Mailpit's SMTP port are not published; only the API talks to them.
  Storage publishes its S3 port only, for download links (see "Attachments").
- The frontend's proxy forwards `/api/` to the API unchanged; it no longer strips the prefix.
  When operator pages arrive it forwards `/op/` the same way, matched with the slash, so the page `/operator` is not sent to the API.
- `E2E_APP_BASE_URL` is the only `Origin` accepted on state-changing requests (any other gets 403) and the base of every link in an email.
  Set it to the origin the suite opens, for example `E2E_APP_BASE_URL=http://localhost:4173` for a Vite preview build.
- The port overrides exist for machines where another project holds a default; CI uses the defaults.
- The API port is the same as the backend's `pnpm dev`, so the two do not run at the same time.

## Pinned clock

The server's clock is frozen at `2026-11-08T10:00:00+03:00` (`2026-11-08T07:00:00Z`), a working Sunday in Riyadh.
Every "now" is that instant until the suite moves the clock (see "Moving the clock").
Everything on this page holds at the pinned instant, before any move, unless it says otherwise.

- A request submitted in the profile has `submittedAt` `2026-11-08T07:00:00.000Z`.
- A normal `legal_opinion` request has its notice deadline (`clock.deadlineAt`) at `2026-11-09T06:00:00.000Z`, Monday 09:00 Riyadh.
- Records created in one run share the same timestamp.
  Lists stay in a fixed order because every list breaks ties by ID, and IDs grow in creation order: newest first where a list is newest first.
- Nothing becomes overdue, escalates, or expires during a run that does not move the clock.
- The shared budget of 60 lookups and loggings per user per hour is counted on this clock, so it does not refill while the clock stands still: a user's 61st lookup or logging answers 429 `too_many_attempts`.
  Spread a suite over several users, or restart the profile, if one user needs more.

## Moving the clock

```
E2E_NOW=2026-11-09T10:00:00+03:00 docker compose -f compose.e2e.yaml up --no-deps --wait api
```

The command replaces the API container with one frozen at `E2E_NOW`, and returns once that API answers at the new instant, after about 4 seconds.
The API, the sweep, and pauses all read the new instant, and it stays frozen there until the next move.
Requests, messages, open pauses, files, and the emails in Mailpit all stay.

Rules for a move:

- `E2E_NOW` is an ISO 8601 instant with an offset (`Z` or `+03:00`); with any other value the API does not start and the command fails.
- Move forward only.
  Nothing refuses an earlier instant, but the page promises nothing after one.
- Keep `--no-deps`, so nothing but the API is touched.
- Set `E2E_NOW` for this one command only, never for the whole shell or CI job: a fresh start would read it too.
- Pass `E2E_API_PORT`, `E2E_APP_BASE_URL`, and `E2E_S3_PORT` again if the run started with them, or the API returns to the defaults.
  Without `E2E_S3_PORT`, new download links would name the default port, where this run's storage does not listen.
- The API is away for a few seconds and its open connections close, so make no call during a move.

`down` then `up`, or `stop` then `up`, without `E2E_NOW` returns to the pinned instant with a fresh seed.
Outside development and test the API refuses to start with a pinned clock, so this cannot move a real one.

### What a move does to the rest of the run

A move affects the whole run, so the specs that move the clock run last.

- **Sessions:** a session ends after 30 minutes without use, and after 12 hours in any case, so sign in again after each move.
- **Links in emails:** a password reset link works for 1 hour, an email verification link for 24 hours, and an invitation link for 7 days, all counted on the profile's clock.
  An invitation that ran out can be sent again with `POST /users/{id}/invitation/resend`; the new link works for 7 days from the moved clock, and the old one stays refused.
- **Limits:** the lockout after five wrong passwords ends after 15 minutes, and the budget of 60 lookups and loggings refills after an hour.
- **Promised deadlines:** a deadline already promised stays the same, except that a pause moves it later by the paused working time.
  The deadlines in the table below are for a request accepted at the pinned instant; one accepted after a move counts from the new instant.
- **Alerts:** the first sweep after a move, within about a second, sends every alert that has come due, for every request in the run.
  - A request still waiting for triage alerts the GC in the app at 70% of its notice time, and in the app and by email once the notice deadline has passed.
    For a normal request submitted at the pinned instant that is Monday 2026-11-09 09:00 Riyadh, so a move of one day already sends it.
  - An accepted request alerts its handler in the app at 70% of its SLA.
    Once the deadline has passed it alerts the section's manager (the GC when there is none) in the app and by email, and one working day later the GC again, in the app and by email.
  - An open pause holds these back.

The seeded request (`2026-0001`, a normal `legal_opinion`) goes through these steps unless a test closes or pauses it:

| Clock (Riyadh) | What the sweep sends |
|---|---|
| from Tue 2026-11-17 10:00 | `sla_at_risk` to `leaver@acme.sa`, in the app |
| after Sun 2026-11-22 10:00 | `sla_breached` to `gc@acme.sa`, in the app and by email |
| from Mon 2026-11-23 10:00 | `sla_breached_escalated` to `gc@acme.sa`, in the app and by email |

### Example: a pause of 3 working days

| Step | Clock (Riyadh) | `legal_opinion`, question and answer | `litigation_case`, court wait and resume |
|---|---|---|---|
| The GC accepts, normal priority | Sun 2026-11-08 10:00 | due `2026-11-22T07:00:00.000Z` | due `2026-11-29T07:00:00.000Z` |
| The pause starts | Mon 2026-11-09 10:00 | `deadlineAt` null, `pause.kind` `requester` | `deadlineAt` null, `pause.kind` `court` |
| The pause ends | Thu 2026-11-12 10:00 | due `2026-11-25T07:00:00.000Z` | due `2026-12-02T07:00:00.000Z` |

## SLA deadlines

When the GC accepts a request (`POST /requests/{id}/accept`), its SLA (the deadline promised for the work) starts.
It is copied from the tenant's SLA policy for the request's confirmed type and priority, so a triage edit before the accept changes it.

The seeded working calendar: Sunday to Thursday, 08:00 to 17:00, time zone `Asia/Riyadh`.
Acme has picked all five known days (`GET /calendar/suggestions` is empty): Ramadan, Founding Day, Eid al-Fitr, Eid al-Adha, and National Day, yearly and with both names.
The first is Ramadan on 2027-02-08, so `GET /calendar/days?year=2026` is empty and `year=2027` lists all five.
No holiday falls before 2026-12-07, so every deadline below counts plain working days.

The seeded SLA policies, as working days, with the notice time in working hours:

| Service type | Normal | Urgent |
|---|---|---|
| `contract_review` | 5 days | 2 days |
| `draft_contract` | 7 days | 3 days |
| `legal_opinion` | 10 days | 4 days |
| `investigation` | 20 days | 10 days |
| `litigation_case` | 15 days | 5 days |

Notice time is 8 working hours for every normal request and 2 for every urgent one.

A request accepted at the pinned instant (Sunday 10:00 Riyadh) gives a legal caller `clock.kind` `sla` and this `clock.deadlineAt`, 10:00 Riyadh on the last working day:

| Service type | Normal | Urgent |
|---|---|---|
| `contract_review` | `2026-11-15T07:00:00.000Z` | `2026-11-10T07:00:00.000Z` |
| `draft_contract` | `2026-11-17T07:00:00.000Z` | `2026-11-11T07:00:00.000Z` |
| `legal_opinion` | `2026-11-22T07:00:00.000Z` | `2026-11-12T07:00:00.000Z` |
| `investigation` | `2026-12-06T07:00:00.000Z` | `2026-11-22T07:00:00.000Z` |
| `litigation_case` | `2026-11-29T07:00:00.000Z` | `2026-11-15T07:00:00.000Z` |

A request logged with `acceptNow` (`POST /requests` with `onBehalfOf`) at the pinned instant gets the same `clock.deadlineAt` from this table, because logging and accepting happen at one instant.

The calendar and policy endpoints (`GET /calendar`, `GET /sla-policies`) are live.
They answer with the values above, and the check compares both responses with this page, as well as the deadlines: a change to the calendar or to any policy moves at least one of them.
`it@acme.sa` and `admin@acme.sa` read and change the calendar (`org.manage`); `gc@acme.sa` and `admin@acme.sa` read and change the policies (`team.manage`), and `it@acme.sa` cannot read them (403).

### Shared tenant: lifecycle actions

A test that deactivates a user, erases one, appoints a GC, or deletes a request changes the shared Acme tenant for the rest of the run: the account is gone or locked, the GC is another person, or a request is missing.
Such a test uses the disposable accounts `leaver@acme.sa` and `former@acme.sa`, or restarts the profile.
Never use `gc@acme.sa`, `admin@acme.sa`, `it@acme.sa`, or the two original handlers for it.
Appointing a GC, even the leaver, makes `gc@acme.sa` the outgoing GC for a month and hands its open work to the new one, so a later spec acting as `gc@acme.sa` gets 403.
An appointment therefore runs last in a run, or on a freshly restarted profile.
The request of `leaver@acme.sa` (`2026-0001`) is the one to hand over or move to another requester.
It is seeded open, and `DELETE /requests/{id}` answers 409 `invalid_transition` until the request is closed or rejected, so a test that deletes it closes or rejects it first.

### Shared settings: restore them

The Acme tenant is shared by every test of a run, and its settings are editable.
A test that changes the calendar (working week, hours, time zone), a holiday or seasonal hours, an SLA policy, or an email domain must put it back before it ends, even when it fails (an `afterEach` or a `finally`).
A deadline in another test moves with any of them.
A yearly entry counts in every year, so put back all of its fields, not only its date.
Put a changed year back with `DELETE /calendar/days/{id}/years/{repeatYear}`.
Put a removed built-in day back with `POST /calendar/suggestions/{builtIn}/accept`; `POST /calendar/days` cannot, because only the server sets `builtIn`.
After the clock was moved past the day, the pick starts a year later, so restart the profile instead.
The same holds for a seeded user's own `timezone`, which `PATCH /me` changes: put it back to `Asia/Riyadh`, or use a fresh sign-up.
Prefer a test that does not touch them: build the state in a tenant of its own when the suite can, and restart the profile when it cannot.

## Seed

One tenant, Acme, on the domain `acme.sa`.
Every user has the password `16734950TestUser!`.

| Email | Role | Name | Locale | Notes |
|---|---|---|---|---|
| `gc@acme.sa` | GC (General Counsel) | `Acme GC` | `ar` | sees triage |
| `admin@acme.sa` | Tenant Admin | `Acme Admin` | `ar` | |
| `it@acme.sa` | IT Admin | `Acme IT` | `ar` | holds `org.manage`: calendar and email domains |
| `handler1@acme.sa` | Handler | `Acme Handler 1` | `ar` | |
| `handler2@acme.sa` | Handler | `Acme Handler 2` | `ar` | |
| `manager@acme.sa` | Section manager | `Acme Manager` | `ar` | manages the section "Commercial"; holds `oversight.section` |
| `commercial@acme.sa` | Handler | `Acme Commercial` | `ar` | a member of "Commercial" |
| `leaver@acme.sa` | Handler | `Acme Leaver` | `ar` | handles one open request (reference `2026-0001`); a disposable account for lifecycle tests |
| `former@acme.sa` | Handler | `Acme Former` | `ar` | already deactivated: `GET /users` shows its `status` as `deactivated`, and it cannot sign in (401 `invalid_credentials`); a disposable account for reactivation tests |

Name and locale are `user.name` and `user.locale` as `GET /me` returns them at the start of a run.
Every account's `user.timezone` is `Asia/Riyadh` at the start of a run.

- One section, "Commercial" (`GET /sections`), has `manager@acme.sa` as its manager and `commercial@acme.sa` as its only handler.
  `handler1@acme.sa` and `handler2@acme.sa` stay in no section, so every deadline, alert, and email on this page for them is unchanged.
  `GET /me` and `GET /users` show `sectionId` as the section's ID for the two Commercial accounts and `null` for everyone else.
  The ID is generated per run: read it, never hard-code it.
- A request accepted for `commercial@acme.sa` is stamped with Commercial: `manager@acme.sa` sees it, may approve and send it back, gets its `approval_requested` notice, and `GET /oversight` answers `manager@acme.sa` with `scope` `section`.
  A request accepted for `handler1@acme.sa` or `handler2@acme.sa` has no section, so its approval goes to the GC.
- The roster is nine accounts, so `GET /users` lists nine at the start of a run (a sign-up adds more), and the handler picker (`GET /users?assignable=true`) lists six: the two original handlers, `commercial@acme.sa`, `manager@acme.sa`, `leaver@acme.sa`, and the GC.
  `former@acme.sa` is not in the picker, since it is deactivated.
- `leaver@acme.sa` and `former@acme.sa` are in no section.
  The one open request was submitted by `commercial@acme.sa` and accepted by the GC for `leaver@acme.sa`, so it has no section stamp.
- Sign-up is open on `acme.sa`: use a fresh address per run such as `e2e-<uuid>@acme.sa`.
  Any other domain is refused with 422, field code `domain_not_registered`.
- Service types (`GET /service-types`): `contract_review` requires an attachment (`attachmentRequired: true`); `draft_contract`, `legal_opinion`, `investigation`, and `litigation_case` do not.
  `investigation` cannot be submitted by a requester (`requesterCanSubmit: false`).
- The seed runs real commands, so it leaves their traces: `leaver@acme.sa` has one unread `assigned` notification, and `commercial@acme.sa` receives a `request_accepted` email (link `/requests/<request id>`) at the first sweep of a run, and Acme's record of changes has five `calendar_day.added` events by `it@acme.sa`.
- One request exists at start, the leaver's (`2026-0001`, open, requester `commercial@acme.sa`); the first request a test makes gets the reference `2026-0002`.
- A tenant made in any other way starts with no holiday and no Ramadan hours, and with five suggestions.

## Mail

Every email lands in Mailpit, which keeps it in memory for the run.
Emails leave through the sweep, which runs once a second in the profile, so an email arrives within about a second of the action that caused it.
Read them through Mailpit's API, for example `GET /api/v1/search?query=to:"<address>"`, then `GET /api/v1/message/<ID>` for the text with the link.

Every email carries one link, `E2E_APP_BASE_URL` followed by one of these paths:

| Email | Link |
|---|---|
| Verify your email (sign-up, resend, and a password reset for an account not yet verified) | `/verify-email?token=<token>` |
| Reset your password | `/reset-password?token=<token>` |
| Sign-up for an address that already has an account | `/login` |
| A request event (accepted, rejected, approved, closed, new message) | `/requests/<request id>` |
| A deadline that passed, after the clock was moved (`notice_breached`, `sla_breached`, `sla_breached_escalated`) | `/requests/<request id>` |
| Approval waits for you (`approval_requested`, to the stamped section's manager; to the GC for an investigation, a request with no section, a section with no manager, or a request the manager handles or filed) | `/requests/<request id>` |
| Request logged for you, to a `prepared` account (every logging until the person completes it; the first logging to an address makes the account) | `/accept-invite?token=<token>` |
| Request logged for you, to an account in any other status | `/requests/<request id>` |
| Invitation (`POST /users/invitations`, or sent again with `POST /users/{id}/invitation/resend`): you are invited | `/accept-invite?token=<token>` |
| A GC replaced by an appointment (`gc_replaced`), to the old GC | `/requests` |
| An approval inherited by a new GC (`approval_inherited`), once per request in Approval whose approver is now the new GC | `/requests/<request id>` |
| A request moved to you as its requester (`requester_changed`), to the new requester; a prepared account gets `/accept-invite?token=<token>` instead | `/requests/<request id>` |
| A role granted by someone other than the GC, to the GC (`role_granted_by_other`) | `/team` |
| Open work moved to the GC after a handler lost the role (`work_reassigned_to_gc`) | `/requests` |

- `<token>` is opaque: 43 characters from `A-Z a-z 0-9 - _`.
- To find a given email, match the link's path, not the email's position in the results.
- An address has one live invite link, so only the newest `request_logged` link for it works.
  An older link answers `POST /auth/accept-invite` with 400 `token_invalid`.
  Pick the newest by Mailpit's `Created` time, never by result order.
- The clock is frozen, so two loggings for one address with no move between them share a submit instant, and the later call wins.
  An older logging that loses a real race never replaces the newer invite, and its email links to `/requests/<request id>` instead.

The order of Mailpit's search results is not part of the profile: it belongs to Mailpit and may change with its version.
Sort by `Created` when the newest email matters.
`Created` is when Mailpit received the email, on the real clock, so it is not frozen like the API's clock.

## Attachments

Uploads go through the API.
Downloads go straight to storage: `GET /attachments/{id}/download-link` answers a `url` on `http://127.0.0.1:58433` (or the `E2E_S3_PORT` port).

- The link needs no session cookie, and it saves the file under its original name, Arabic names included (`Content-Disposition: attachment`).
- A link lives 5 real minutes from the moment it is asked for, however far the profile's clock is from the real time.
- `expiresAt` follows the pinned clock, so never compare it with the real time: the link would look expired while it still works.
- Open the link in the browser (a navigation or a download) rather than `fetch` it.
  The profile promises nothing about a cross-origin `fetch` of storage.

## How it is checked

`test/profile/check-profile.ts` checks every promise above, over HTTP on the default ports, in the backend's CI on every pull request (job `e2e-profile`).
Its constants are this page's values; a change to either is a change to both.

## Changes

- 2026-11-26: first version (issue #21).
- 2026-11-27: seed names and locales, email link paths, and Mailpit result order (issue #30).
- 2026-11-30: the seeded calendar and SLA policies, and the deadline of every type and priority accepted at the pinned instant (issue #39).
- 2026-11-30: the `request_logged` email and its two links, that only the newest invite link for an address works, and that a request logged with `acceptNow` gets the SLA table's deadline (phase 5, T11).
- 2026-12-11: the account `it@acme.sa`, the `user_invited`, `role_granted_by_other`, and `work_reassigned_to_gc` email links, the live calendar and policy endpoints, and the rule to restore shared settings (phase 7, T17a).
- 2026-12-14: the accounts `manager@acme.sa` and `commercial@acme.sa`, the section "Commercial" with `sectionId` in `GET /me` and `GET /users`, the `approval_requested` email link, and a roster of seven (phase 8, T17).
- 2026-12-14: the manager's `sla_breached` promise removed (nothing goes overdue in a run), the roster of seven holds at the start of a run, and every `approval_requested` recipient is named (phase 8, D2 review).
- 2026-12-17: the accounts `leaver@acme.sa` (one open request, `2026-0001`) and `former@acme.sa` (deactivated), a roster of nine and a handler picker of six, the first new request of a run is now `2026-0002`, the `gc_replaced`, `approval_inherited`, and `requester_changed` email links, and the rule for lifecycle actions on the shared tenant (phase 9, T19).
- 2026-12-17: correction to the entry above: an appointment runs last in a run (it makes `gc@acme.sa` the outgoing GC), the leaver's request must be closed or rejected before it can be deleted, and the seed's traces (the leaver's unread `assigned` notification, the `request_accepted` email to `commercial@acme.sa`) are listed (phase 9, F review).
- 2026-12-25: one origin split by path (ADR 0018): the API is called at `/api/...` and a path without it is 404, the proxy no longer strips `/api`, any `Host` header is accepted, and the session cookie has `Path=/api`.
- 2026-12-28: the suite can move the clock forward during a run, what a move does to the rest of the run, and the emails of passed deadlines; nothing changes for a run that never moves it (issue #106).
- 2026-12-28: attachment downloads work from the host: storage is published on `127.0.0.1:58433` (`E2E_S3_PORT`), and download links point there (issue #101).
- 2026-12-30: `GET /me` returns `user.timezone`, `Asia/Riyadh` for every seeded account (issue #111).
- 2026-12-30: the entries of `GET /calendar/days` have names, a length, `repeats`, `builtIn`, and `occurrences`, and no `label` or `endDate`; the kind `ramadan` is now `seasonal_hours`; a start date outside 1970-01-01 to 2200-12-31 is refused, and so is a length over 366 days; National Day is yearly; no deadline moved (issue #112).
- 2026-12-30: the seeded Acme picks the five known days through the new `GET /calendar/suggestions` and `POST /calendar/suggestions/{builtIn}/accept`, so `GET /calendar/days?year=2026` is now empty, National Day starts in 2027, and the record of changes has five `calendar_day.added` events by `it@acme.sa`; no deadline moved (issue #112).
- 2026-12-30: an invitation can be sent again, and only its newest link works (issue #113).
- 2026-12-30: each occurrence of `GET /calendar/days` has `repeatYear` and `changed`; no date and no deadline moved (issue #112).
- 2026-12-30: one year of a yearly entry can be changed (`PUT /calendar/days/{id}/years/{repeatYear}`) and put back (`DELETE` on the same path), and a test that changes a year puts it back; nothing changes for the seed or its deadlines.
- 2026-12-30: a holiday may close the company for any number of days up to 2200-12-31, or for 365 days every year; no seeded value and no deadline moved (issue #112).
- 2026-12-30: working hours and seasonal hours last at least 60 minutes; no seeded value and no deadline moved.
