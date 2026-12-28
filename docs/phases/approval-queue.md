# Approval queue and browser downloads in the test profile (backend)

Inputs: issues [#100](https://github.com/amoorihesham/watheeq-backend/issues/100) and [#101](https://github.com/amoorihesham/watheeq-backend/issues/101), [design.md](../design.md), [codebase.md](../codebase.md), [test-profile.md](../test-profile.md), [phase-8.md](phase-8.md) Q3 and Q4, ADR 0012, contract [openapi.yaml](../../contracts/openapi.yaml) v0.23.0.
Status: approved by the owner 2026-12-28 as one PR; Q1 resolved, building.

## Goal

- A GC or section manager opens one list, `GET /requests?queue=awaiting_my_approval`, and sees the requests they may approve or send back now.
- The frontend's end-to-end suite downloads an attachment from the test profile in a browser on the host, under its original name.
- The contract says that `assigned_to_me` also holds closed requests.

Out of scope: a count of waiting approvals in `GET /oversight`, new response fields, and any change to who may approve.

## Decided by the owner

- The queue is named `awaiting_my_approval`.
- Order is newest first, unless the time a request entered Approval is already cheap to sort by.
  Finding 3 shows it is not, so the order is newest first.

## What the code says today

1. **The approval rule is already one function.**
   `canApprove` in `src/requests/core/policies.ts` is `inApproval`, `hasApprovalRight`, and not `isSelfApproval`; `canSendBack` is the same function.
   - `request.approve_any` (the GC) covers every request in Approval, investigations and their own included.
   - `request.approve` covers requests whose stored section the caller manages now, except those they handle or filed.
   - Investigations are never stamped with a section (check in `migrations/0026_request_section.sql`), so no section manager gets one through the stamp.
   - `allowedActions` uses `canApprove`, and the approve command uses the same three parts.
2. **The list can call the same function.**
   `at_risk` and `overdue` already read the visible set, filter it in the app, and page it with a cursor (`src/requests/list-requests.ts`, the `if (derived)` branch).
   The new queue takes the same path with `canApprove` as the filter.
3. **The time of entering Approval is not stored on a request.**
   - `requests` has no such column (`src/platform/db/schema.ts:299-332`).
   - Its indexes cover only requester, handler, and section (`migrations/0008_requests.sql:70-71`, `migrations/0026_request_section.sql:24`).
   - The time exists only inside `request.moved` audit events, as `toStageKey` in their JSON data.
   - The index at `migrations/0017_messages.sql:49` finds one request's events, but does not sort requests by them.
   - The cursor is not the obstacle: `encodeTimeCursor` in `src/platform/http/cursor.ts` takes any time and ID.
4. **Queue permission is one check.**
   `mayUseQueue` in `src/requests/core/queues.ts` lets anyone with `request.work` or `request.read_all` use every queue but `mine`.
   Unchanged, it would let in handlers and the outgoing GC.
5. **The contract and the code must change in the same commit.**
   The contract validates the query, and a queue name `listRequests` does not know gets no filter.
   Adding only the enum value would list everything the caller may see.
6. **`assigned_to_me` does hold closed requests.**
   `listRequests` filters it by `handler_id` only, and `QUEUE_STATES` has no entry for it.
   The case `keeps what they handle outside the set...` in `src/requests/list-requests.test.ts` already expects a closed one there.
7. **Links are signed for the internal storage address.**
   `s3()` in `src/platform/storage/s3.ts` builds one client from `S3_ENDPOINT`, and both signing and the API's own calls use it.
   The host is part of the signature, so rewriting it afterwards breaks the link.
   No existing setting separates the two addresses.
8. **Links are also signed with the pinned clock.**
   `downloadAttachment` passes `now()` as the signing time.
   Storage judges a link by its own real clock: a test in `src/attachments/routes.test.ts` shows a link signed 6 minutes ago gets 403, and codebase.md section 9 states the rule.
   So a reachable address alone still gives a refused link.

## Open questions

- **Q1. What the queue shows while a tenant is suspended or its subscription has ended.**
  Scenario: Acme's subscription ended yesterday with three contracts in Approval, and the GC opens the approval tab.
  Every write is refused, and the detail page returns an empty `allowedActions`, so issue 100's "every row has `approve` in its `allowedActions`" cannot hold.
  (a) Keep listing the three. Cost: the rows have no approve button on the detail page, and the contract needs a sentence saying so.
  (b) Return an empty list. Cost: the GC reads "nothing is waiting", which is false, and this becomes the only queue that depends on the tenant's state.
  Pick: (a); reads stay truthful in a read-only tenant, as in every other queue. I'd switch to (b) if the frontend approves straight from the list row without reading `allowedActions`.
  Touches one sentence and one test in T2.
  Resolution (owner, 2026-12-28): (a), keep listing them; the contract says that rows have no `approve` action while the tenant is read-only.

## Defaults taken

Queue:
- `canApprove` filters the rows in the app; the database only narrows to state `open` and stage `approval`.
  Why: a second copy of the rule in SQL could drift from `allowedActions`.
- The queue is allowed with `request.approve` or `request.approve_any`, and is 403 for everyone else.
  Why: these are the permissions the approval rule reads, and the outgoing GC holds neither.
- A section manager who manages no section gets 200 with an empty list.
  Why: queue access is decided by permission, and they hold `request.approve`.
- A paused request in Approval is listed.
  Why: approving it is allowed and ends the pause.
- It is not a figure queue, so it starts from `visibleRequests`.
  Why: no oversight figure counts it.
- The contract goes to 0.24.0, with the `assigned_to_me` sentence in the same bump.
  Why: a new enum value is an addition, and one hand-off is enough.

Downloads:
- A new optional setting, `S3_PUBLIC_ENDPOINT`, is used only for signing links; unset, `S3_ENDPOINT` is used as today.
  Why: phase 3's notes and the roadmap already foresee it for production, and a profile-only network trick would leave that gap open.
- A second `S3Client` does the signing.
  Why: no new dependency, and signing opens no connection.
- Links are signed with the machine's real clock, while `expiresAt` stays on the app's clock.
  Why: storage checks real time, and in production the two clocks are the same.
  This is a named exception to "all time comes from `now()`", recorded in codebase.md.
- The tenant export link follows the same two rules.
  Why: it uses the same signing function.
- The profile publishes storage on `127.0.0.1:58433`, overridable with `E2E_S3_PORT`.
  Why: it follows the existing pattern (mail is 58025 in dev and 58125 in the profile; storage is 58333 in dev).
- Only the S3 port is published, not the storage server's internal ports.

## Task checklist

Each task is done only when `pnpm check` passes, run as in "Verification".

### Part A - the approval queue

- [x] T1 Let the app-filtered list path take any filter
  - What: in `listRequests`, replace the `at_risk`/`overdue` comparison with a "keep this row" function, so another queue can use the same read, sort, and paging.
  - Done when: `at_risk` and `overdue` return the same requests, order, and pages as before.
  - Test: the existing `list-requests.test.ts`, `derived-queues.test.ts`, and `get-oversight.test.ts` pass unedited.
  - Needs: nothing.
  - Files: `src/requests/list-requests.ts`.
- [x] T2 Add the queue `awaiting_my_approval` (adds a guard: run the mutation check)
  - What: add the value to the contract enum and `REQUEST_QUEUES`, the permission rule to `mayUseQueue`, and the filter to `listRequests`.
    Select `section_id`, and look up each distinct section's manager once per call with `findManagerOfStamp`, as `notify-approver.ts` does.
    In the contract: bump to 0.24.0, add a table row, add the 403 rule, correct "the outgoing GC reads through every queue", and add Q1's sentence.
  - Done when:
    - The GC sees every request in Approval in their tenant, including an investigation, one they handle, and one they filed.
    - Mona, manager of Commercial, sees Commercial's requests in Approval, and not another section's, one with no section, an investigation, or one she handles or filed.
    - After Nadia replaces Mona as manager, Nadia sees them and Mona does not.
    - A section manager with no section gets 200 and an empty list.
    - A requester, handler, IT-Admin, Tenant-Admin, and outgoing GC each get 403 `forbidden`.
    - After an approve or a send-back, the request is gone from the list.
    - Requests come newest submitted first, and paging with `limit=1` repeats and skips none.
    - `serviceType` and `handlerId` narrow the list.
  - Test:
    - `queues.test.ts`: the permission for every role.
    - `list-requests.test.ts`: the cases above, using `makeApprovalFixture`.
    - `list-requests.test.ts`, the drift test: for the GC and each manager, the queue's IDs equal the IDs whose `getRequestDetail` lists `approve`, over a mix of stages, sections, and handlers.
    - `routes.test.ts`: the 200 matches the contract, the 403s, and approve then gone, over HTTP.
    - Mutations that must turn a test red: remove the `mayUseQueue` rule; replace the `canApprove` filter with "keep all".
  - Existing tests that read the enum from the contract:
    - `test/outgoing-gc-read-only.test.ts` expects 200 for every queue before `endsAt`, so it must now expect 403 for this one.
    - `test/section-manager-sees-no-investigation.test.ts` covers it automatically; add that Mona's list is exactly the control request.
    - `test/admins-see-no-request.test.ts` accepts 200 or 403 and needs no edit.
  - Tests with their own hard-coded queue list: `test/internal-note-guard.test.ts` and `test/demo/phase-5.test.ts` expect 200 for handlers, so they stay as they are.
  - Needs: T1.
  - Files: `contracts/openapi.yaml`, `src/requests/core/queues.ts`, `src/requests/list-requests.ts`, and the five test files named above as edited.
- [x] T3 State what `assigned_to_me` holds, and update the docs
  - What: add to `listRequests` in the contract: "`assigned_to_me` holds every request whose assigned handler is the caller, closed ones included."
    Add the new queue to the app-filtered lists in codebase.md section 7 and to "Derived list cost" in design.md.
    `prd.md` does not change: FR-5.9 to FR-5.11 stay true, and no requirement lists the queues.
  - Done when: a reader of the contract can tell that closed requests are in `assigned_to_me`, and behaviour is unchanged.
  - Test: a named case in `list-requests.test.ts`: a handler's closed request is in `assigned_to_me`, with `clock` null.
  - Needs: T2, for the shared version bump.
  - Files: `contracts/openapi.yaml`, `src/requests/list-requests.test.ts`, `docs/codebase.md`, `docs/design.md`.

### Part B - downloads in the test profile

- [x] T4 Sign links for a public storage address
  - What: add the optional `S3_PUBLIC_ENDPOINT` to the config, with the same URL checks as `S3_ENDPOINT`.
    `s3()` also returns a signing client built from it, and `signDownloadLink` uses that client.
    Uploads, reads, and deletes keep the internal client.
  - Done when:
    - With the setting, a link starts with the public address and downloads the file.
    - Without it, links are as today.
    - A value that is not an http or https URL stops the server at start with a message naming the variable.
  - Test:
    - `config.test.ts`: set, unset, and invalid.
    - A storage test where `S3_ENDPOINT` is a dead port and `S3_PUBLIC_ENDPOINT` is the local store: the link downloads, while a direct storage call fails.
  - Needs: nothing.
  - Files: `src/platform/config/config.ts`, `config.test.ts`, `src/platform/storage/s3.ts`, `s3.test.ts`, `download-link.ts`, `.env.example`, `docs/roadmap.md` (its line about a storage host now names the setting).
- [x] T5 Sign links with the real clock
  - What: `signDownloadLink` signs at the real time by default; only a test passes another time.
    `downloadAttachment` and `getTenantExport` stop passing `now()` for signing and keep it for `expiresAt`.
  - Done when: with the app's clock pinned to 2026-11-08, a link answers 200 with the file's bytes, and `expiresAt` is 5 minutes after the pinned instant.
  - Test: that case in `src/attachments/routes.test.ts`, with an Arabic file name; it fails with 403 before the change.
    The "refused after 5 minutes" case still passes by giving an old signing time.
  - Needs: T4 (same function).
  - Files: `src/platform/storage/download-link.ts`, `src/attachments/commands/download-attachment.ts`, `src/organization/commands/get-tenant-export.ts`, `src/attachments/routes.test.ts`, `src/organization/routes.test.ts` (stale comment), `docs/codebase.md` (settings, the clock exception, the signed-link test rule).
- [x] T6 Publish storage from the profile and prove a download
  - What: in `compose.e2e.yaml`, publish `127.0.0.1:${E2E_S3_PORT:-58433}:8333` and set `S3_PUBLIC_ENDPOINT` to the same address.
    `S3_ENDPOINT` stays `http://s3:8333`.
    Update the comments there that say S3 is not published.
  - Done when:
    - From the host, a returned link answers 200 with the uploaded bytes.
    - `Content-Disposition` is `attachment` and carries the Arabic name in `filename*`.
    - Upload still works, which shows the internal address is intact.
    - With `E2E_S3_PORT=58500`, links use port 58500 and open.
  - Test: `check-profile.ts before-restart` uploads a PDF with an Arabic name, submits it on a contract_review, asks for the link, and checks origin, status, bytes, and name.
  - Docs:
    - `docs/test-profile.md`: the address table, the "not published" line, passing `E2E_S3_PORT` again on a clock move, the Attachments section, and a Changes entry.
      Attachments must say that a link lives 5 real minutes, that `expiresAt` follows the pinned clock, and that the browser should open the link rather than `fetch` it.
    - `docs/design.md`: the Attachments line.
    - ADR 0012: add a dated amendment saying the "revisit for downloads" trigger is met.
  - Needs: T4, T5.
  - Files: `compose.e2e.yaml`, `test/profile/check-profile.ts`, and the three docs above.

### After the merge

- [ ] T7 Tell the frontend and sync
  - What: open one `handoff` issue for contract 0.24.0 and one for the profile change, answer and close #100 and #101, and update `.product-sync` the way commit `5c5d3f7` did.
  - Done when: both hand-offs exist on `amoorihesham/watheeq-front`, both requests are closed with a comment, and `contract_sha` is the merged contract commit.
  - Test: `gh issue view` on each, and `.product-sync` read back.
  - Needs: the PR merged; pushes and merges wait for the owner.

## Slice

One PR from `feat/approval-queue`, about 30 files, reviewed as a whole after T6 (owner, 2026-12-28).

| Part | Tasks | Files | Demo |
|---|---|---|---|
| A | T1 to T3 | about 12 with this plan | The GC and a section manager each open their approval list, approve one, and it disappears |
| B | T4 to T6 | about 19 | A file with an Arabic name downloads in a browser from the running profile |

## Verification

Full check for each task, outside VS Code's process tree:

```
pnpm infra:up
systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
```

Issue 100, end to end on the running profile:
1. As the GC, accept one request for `commercial@acme.sa` and one for `handler1@acme.sa`; as each handler, move theirs to Approval.
2. As `manager@acme.sa`, open `/api/requests?queue=awaiting_my_approval`: only the Commercial request is there.
3. As the GC, open the same address: both are there.
4. As `handler1@acme.sa`, open it: 403.
5. As the manager, approve the Commercial request: it is gone from both lists.
6. As the GC, send the other one back: it is gone too.

Issue 101, end to end:
1. `docker compose -f compose.e2e.yaml up --build --wait`, then `node test/profile/check-profile.ts before-restart`.
2. Restart with `down` then `up --wait`, and run `after-restart`, then `clock-move`, as CI does.
3. In a real browser on the host, open a link for a file with an Arabic name, and check the saved file's name and content.
4. Repeat step 3 with `E2E_S3_PORT` set to another port.

Results:
- Issue 100, 2026-12-28, passed on the running profile: walked as GC, manager, handlers, IT-Admin, and leaver, and approve and send-back each removed the request.
- Issue 101, 2026-12-28, passed on the running profile: headless Chromium saved the Arabic-named PDF from port 58433 with its exact bytes, and port 58500 was checked with the profile script (`fetch`), not a browser.

## Risks

- **Contract without code:** the enum value alone would list everything the caller may see (finding 5); T2 keeps both in one commit.
- **Database filter narrower than the rule:** if `canApprove` ever covers another stage, the list would miss it; the drift test compares the list with `allowedActions` to catch that.
- **Two clocks in one reply:** in the profile, `expiresAt` is weeks away from the link's real expiry; a frontend that compares it with the real time would call the link expired, so the page and hand-off say so.
- **Production address:** if production storage is private and `S3_PUBLIC_ENDPOINT` is not set, links do not open, exactly as today; the roadmap's pre-deployment list carries it.
- **Published storage with a known key:** it listens on 127.0.0.1 only and holds only throwaway test files.

## Deferred hardening

- Longest in Approval first: add an `approval_entered_at` column, written by the move into Approval, when approvers say old requests get lost at the bottom.
- An index on open requests in Approval: add it when this list misses the speed target (NFR-10) or a tenant's open requests reach the thousands, the trigger design.md already uses.
- Cross-origin rules on the storage bucket: add them if the frontend must `fetch` a file instead of opening the link.
