# Send an invitation again (backend)

Inputs: issue [#113](https://github.com/amoorihesham/watheeq-backend/issues/113), contract [openapi.yaml](../../contracts/openapi.yaml) v0.27.0, [ADR 0005](../decisions/0005-audit-ids-only.md), [ADR 0006](../decisions/0006-command-endpoints-and-uuid-ids.md), [ADR 0017](../decisions/0017-tenant-read-only-gate-export-and-deletion-run.md).
Status: done, merged 2026-12-30 (#122).
No `handoff` issue: the owner chose a comment on #113 instead.
Plan: none, this is one small change.
Needs: branch `feat/calendar-empty-start` (contract 0.27.0); this one, `feat/resend-invitation`, is stacked on it.

## Goal

A person who may invite someone can send that person's invitation again, whether or not the first one ran out.
The new link works for 7 days, and the earlier link stops working.

## Reproduction

Done on the e2e profile before this spec:

1. The IT-Admin invites `omar@lawpartners.sa`, whose domain is not registered.
2. On day 9 the link answers 400 `token_invalid`.
3. Inviting the address again is 409 `email_taken`, sign-up is 422 `domain_not_registered`, and a password reset sends nothing.
4. No resend path exists (404).

The only way out today is to deactivate Omar, which erases the account, and invite him again.

## Root cause

The tenant side has no operation that replaces an invitation's link; only an operator can do it, and only for the first Tenant-Admin (`src/organization/commands/resend-tenant-admin-invite.ts`).

## Decided by the owner

2026-12-30, "a", on whether there is a limit on resending: no limit.
The button always works, the person may get several emails, and only the newest link opens.
Only a signed-in person allowed to invite can do it, and their name is recorded.

Deferred: a limit of its own, for example 5 an hour per invited person, never the shared public one.
It comes back if admins flood people, or if the email provider complains about volume.

## Read first

- `.claude/rules/contracts.md`, `.claude/rules/database.md`, `.claude/rules/testing.md`: the version, lock, and race test rules.
- `docs/codebase.md` section 5 (the order of refusals) and section 7 (lock order).
- `src/organization/commands/resend-tenant-admin-invite.ts` and its test: the closest precedent, for the steps and for the races.
- `src/users/commands/invite-user.ts` and `src/users/core/policies.ts`: the rule being reused.
- `src/auth/commands/lock-invited-account.ts`, `src/auth/commands/reissue-invitation.ts`, `src/notifications/commands/cancel-pending-invite-emails.ts`: reused unchanged.
- `src/users/commands/deactivate-user.ts` and `src/auth/commands/accept-invite.ts`: the other sides of the races.

## Behaviour

`POST /users/{id}/invitation/resend`, operation `resendInvitation`, no body.
Contract 0.27.0 becomes **0.28.0**: one added operation, nothing breaking.

### Success

200 with the `User`, still `invited`.
In one transaction:
- The link is replaced: the new one is valid for 7 days from now, and the old one is 400 `token_invalid`.
- An invitation email not sent yet is dropped, and one new `user_invited` email is queued.
- `user.invited` is written again, with the caller as the actor.

Name, email, language, roles, who granted them, `outsideDomains`, and `createdAt` do not change.

### Who may do it

The same rule as inviting the person now, `canInvite`, on what is stored: the roles they hold at this moment, and their `outsideDomains`.

| The invited person holds | On a registered domain | `outsideDomains: true` |
|---|---|---|
| `requester`, or no role | GC, IT-Admin, Tenant-Admin | IT-Admin, Tenant-Admin |
| `handler` or `section_manager` | GC, Tenant-Admin | Tenant-Admin |
| `it_admin` or `tenant_admin` | Tenant-Admin | Tenant-Admin |

With several roles, the caller needs the permission of each.

### Refusals, in this order

| Case | Answer |
|---|---|
| No session | 401 `unauthenticated` |
| The company is suspended or ended | 409 `tenant_suspended` or `tenant_ended`, from the existing gate |
| `{id}` is not a UUID | 404 `not_found` |
| The caller may invite nobody (requester, handler, section manager, outgoing GC) | 403 `forbidden`, before any read, so also for an unknown ID |
| Unknown ID, or a person of another company | 404 `not_found` |
| The person is not `invited` | 409 `invalid_transition` |
| The caller may invite people, but not with these roles or this address | 403 `forbidden` |

A refusal changes nothing: the old link stays as it was, and no email or event is written.

### The event

`user.invited`, `targetType` `user`, `targetId` the person's ID, `actor_id` the caller.
`data` is `{ userId, roles, outsideDomains }`, IDs and codes only (ADR 0005).
`roles` is what the person holds now, in role order, so a requester gives `["requester"]`.
The caller's name is resolved when the record is read, as for every event.

## Files

17 files, none generated, no migration; well under the limit of 40.

Source (3):
- add `src/users/commands/resend-invitation.ts`: `resendInvitation(deps, actor, userId): Promise<void>`.
- change `src/users/core/policies.ts`: `canInviteSomeone`.
- change `src/users/routes.ts`: register the operation.

Tests (8):
- add `src/users/commands/resend-invitation.test.ts`.
- change `src/users/core/policies.test.ts` and `src/users/routes.test.ts`.
- change `test/tenant-isolation.test.ts`, `test/tenant-read-only.test.ts`, `test/outgoing-gc-read-only.test.ts`, `test/internal-note-guard.test.ts`: the walks that must know every operation.
- change `test/profile/check-profile.ts`: the reproduction on the moved clock.

Contract and docs (6):
- change `contracts/openapi.yaml`.
- change `docs/prd.md`, `docs/design.md`, `docs/codebase.md`, `docs/test-profile.md`.
- change this file: the status line and the guard proof.

## Steps

1. **Requirement.** Add FR-2.2a to `docs/prd.md` (words below).
2. **Contract.** Edit `contracts/openapi.yaml` as below.
   The operation is built in the same commit, so it never carries `x-status: planned`.
3. **Policy.** Add to `policies.ts`:
   `canInviteSomeone(permissions)` is true when `canGrantRole` allows at least one role of `ROLES`.
4. **Command.** Write `resendInvitation` in this order:
   1. `canInviteSomeone` is false: 403, before the transaction.
   2. Open the transaction and call `lockInvitedAccount` with the actor's tenant and the ID, without `movesAddress`.
      Null is 404; `invited` false is 409 `invalid_transition`.
   3. Only now read the roles with `findLiveGrants` (`src/users/queries.ts`), in a statement of its own after the lock.
   4. Judge `canInvite` with those roles and `unregistered` when `outsideDomains` is true, else `registered`.
      False is 403.
   5. `reissueInvitation` without `moveTo`; `email_taken` cannot happen there, so throw a plain `Error` as the operator command does.
   6. `recordAuditEvent`, then `cancelPendingInviteEmails`, then `queueEmail` with `user_invited` and `/accept-invite?token=<token>`.
5. **Route.** Copy the shape of `reactivateUser`: run the command, answer `readUser`.
6. **Walks.** Add the operation to the four lists and cases below.
7. **Tests** below, then the guard proof.
8. **Docs and the profile** as below.

## Locks and races

- The command locks one row, the invited person's user row, `FOR NO KEY UPDATE`, before it touches the invitation or the outbox.
  That is the order `acceptInvite`, `deactivateUser`, `grantRole`, and sign-up already use, so they queue and never meet in a circle.
- It takes no lock on the tenant row.
  Nothing that holds a user row may lock a tenant row (`docs/codebase.md` section 7), and a tenant command already past the gate when a suspension commits is allowed to finish (ADR 0017).
- `test/lock-order.test.ts` and `test/lock-strength.test.ts` need no new entry: the lock is the existing `lockInvitedUser`.

| Meets | Who is first | Result |
|---|---|---|
| Accepting the old link | the accept | the account is `active`, the resend is 409 `invalid_transition` |
| | the resend | the accept is 400 `token_invalid`, the new link works |
| Deactivating the person | the deactivation | the resend is 409, and the erased account gets no link and no email |
| | the resend | the deactivation clears the new link and the new email too |
| A second resend | either | both answer 200, one link is live (the later one), one email waits |
| Granting a role | the grant | the resend is judged with the new role |
| The sweep sending the old email | the sweep | the person gets both emails, and only the newest link opens |

## Edge cases

- **The first email was never sent.** It is dropped, so the person gets one email, with the link that works.
- **A `prepared` person** (made by a request logged for them, never invited): 409 `invalid_transition`.
  Their way in is unchanged: sign up on the registered domain, or a new request logged for them, which sends a new link.
- **A person who signed up instead** is `pending_verification`: 409; `resendVerification` is their path.
- **Roles changed since the invitation.** Omar was invited as a requester by the IT-Admin, and the Tenant-Admin then made him a handler: the IT-Admin is now 403, and the Tenant-Admin may resend.
- **The address's domain was registered or removed since.** Nothing is judged again: `outsideDomains` stays as stored, and it decides who may resend.
- **The first Tenant-Admin's own invitation.** Until it is accepted nobody in the company holds `roles.manage_admin`, so no tenant caller can resend it, and the operator's command stays the way.
  Once accepted it is 409 here, as for anyone.
- **A second Tenant-Admin**, invited by the first, is resent here like anyone else.
- **Suspended or read-only company:** refused by the gate, since the operation is not marked `x-when-read-only`.
- **Deleting or deleted company:** the session hook refuses every session, so the answer is 401.
- **An email queued just before a suspension** waits until the company is open again, as every invitation email does; if its link ran out meanwhile, resend again.
- **A slow or doubled click** gives two emails at most per click pair, and only the newest link opens.

## Contract text

If 1c moved a sentence quoted here, find it by its words, not by a line number.

**`info.version`**: `0.28.0`.

**New path**, after `/users/{id}/reactivate`:

```yaml
  /users/{id}/invitation/resend:
    parameters:
      - $ref: '#/components/parameters/UserId'
    post:
      tags: [users]
      operationId: resendInvitation
      summary: Send a person's invitation again, with a new link (FR-2.2a)
      description: |
        For a user whose status is `invited`, whether or not the earlier invitation has run out.
        The `user_invited` email goes out again with a new link, valid 7 days from now, and the earlier link stops working (400 `token_invalid`).
        The name, the email, the roles, and `outsideDomains` stay as they are.
        The `outsideDomains` that decides is the value stored at the invitation; the domain list is not judged again.
        The caller needs the permission to invite this person now, by the roles the user holds at this moment (see the table on the `users` tag); a user with no role counts as a requester, and one with `outsideDomains: true` needs `org.manage` as well.
        Refusals come in this order: 403 for a caller who may invite nobody (whether or not the user exists), 404 (the user is not in the caller's tenant), 409 `invalid_transition` for a user who is not `invited` (`prepared`, `pending_verification`, `active`, or `deactivated`), then 403 for a caller who may not invite someone with these roles or this address.
        There is no limit on how often it is called: each call queues a new email, an earlier one not sent yet is dropped, and only the newest link opens.
        The GC is not told, since no role is given.
        Writes `user.invited` to the record of changes again, with the caller as the actor.
      responses:
        '200':
          description: Sent again; an invitation email is queued.
          content:
            application/json:
              schema: { $ref: '#/components/schemas/User' }
        '400': { $ref: '#/components/responses/BadRequest' }
        '401': { $ref: '#/components/responses/Unauthenticated' }
        '403': { $ref: '#/components/responses/Forbidden' }
        '404': { $ref: '#/components/responses/NotFound' }
        '409': { $ref: '#/components/responses/InvalidTransition' }
        '500': { $ref: '#/components/responses/InternalError' }
```

**The operations table on the `users` tag**, after `inviteUser`:

```
| `resendInvitation` | what `inviteUser` needs for the roles the person holds now; a person with `outsideDomains: true` needs `org.manage` as well (the value stored at the invitation; the domain list is not judged again) |
```

**The email links in `info.description`**: "sent by `POST /users/invitations` for an `invited` account" becomes "sent by `POST /users/invitations` and `POST /users/{id}/invitation/resend` for an `invited` account".

**`inviteUser`**, before "Writes `user.invited`":

```
409 `email_taken` means the address already has an account.
If that person is `invited` in this tenant, `resendInvitation` sends them a new link.
The same 409 also covers an account in another status or in another tenant, where a resend does not help; the answer does not say which it is.
```

**`acceptInvite`**:
- "the invitation email of `POST /users/invitations` (for an invited account)" becomes "the invitation email of `POST /users/invitations` or `POST /users/{id}/invitation/resend` (for an invited account)".
- "each newer logging for the same address replaces it, so only the newest email's link works" becomes "each newer logging for the same address, and each `resendInvitation`, replaces it, so only the newest email's link works".
- "with nothing changed; the person signs up instead." becomes "with nothing changed; the person signs up instead, or, while the account is still `invited`, gets a new link through `resendInvitation`."

**`user.invited` in `AuditEvent`**: "Also written by Watheeq (tenant creation, invite resend)." becomes:

```
Written again by `resendInvitation`, where `actor` is who sent it again and `roles` are the roles the person holds then (a requester is `[requester]`). Also written by Watheeq (tenant creation, invite resend).
```

## Docs

**`docs/prd.md`**, after FR-2.2, the exact words:

```
**FR-2.2a.** The system must let anyone who may invite a person send that person's invitation again while the person is still invited (not accepted, signed up, or deactivated), with a new link that works for 7 days and replaces the earlier one, and must record who sent it.
*Check:* on day 9 the IT-Admin sends a contractor's invitation again; the new link completes sign-up, and the earlier link is refused.
```

The journeys and FR-R4 need no change: sending an invitation again is part of inviting.

**`docs/design.md`**, the line on an `invited` account's one live invite, add: "`resendInvitation` replaces that invite with a new one, valid 7 days, and drops an invitation email not sent yet."

**`docs/codebase.md`**:
- Section 5, after the "404 first" exception, add: "`resendInvitation` answers 403 before any read to a caller who may invite nobody, then 404, 409, and 403 for a caller who may not invite this person; the last one depends on the roles the person holds, so it comes after the state."
- Section 7, after the list of calls that turn a link into a change, add: "`resendInvitation` replaces the link under the same user row lock and reads the person's roles after it, so an accept, a deactivation, or a role change is seen."

**`docs/test-profile.md`**:
- "Links in emails", add: "An invitation that ran out can be sent again with `POST /users/{id}/invitation/resend`; the new link works for 7 days from the moved clock, and the old one stays refused."
- The mail table, the invitation row: "Invitation (`POST /users/invitations`, or sent again with `POST /users/{id}/invitation/resend`): you are invited".
- "Changes", with the build date: "an invitation can be sent again, and only its newest link works (issue #113)."

## Choices settled

- **The path is the one the issue proposes**; it also matches the operator's `/tenants/{id}/admin-invite/resend`.
- **409 `invalid_transition`, not the operator's `invite_accepted`.**
  The tenant contract has no such code, and `invited` can also end by sign-up or deactivation.
- **`user.invited` again, not a new code.**
  The operator's resend already does this, the reader and the frontend already know the code, and the actor and time tell the two apart.
- **The stored `outsideDomains` decides, not a new look at the domain list.**
  The caller sees that field on the `User`, so the button and the answer agree, and `acceptInvite` does not judge the domain again either.
- **403 before any read only for a caller who may invite nobody.**
  It reveals nothing, as for `inviteUser`; any later 403 depends on the person, so it follows 404 and 409.
- **The GC is not told.** FR-R7 is about a role being given, and none is.
- **The operator's command is not shared or changed.**
  It has another caller, other refusals, and a second record; the shared parts are already functions of their own.
- **No migration:** `invitations` holds one row per person, and the upsert replaces it, expired or not.
- **No decision record:** an addition, easy to undo.

## Tests

Expected values are typed by hand.
All tests of the new command fail before the change, because the operation does not exist.

`src/users/core/policies.test.ts`, unit, `canInviteSomeone` by role: `gc`, `it_admin`, `tenant_admin` true; `requester`, `handler`, `section_manager`, `outgoing_gc` false.

`src/users/commands/resend-invitation.test.ts`, integration.
Each test invites its own person through `inviteUser`, in the file's own tenant, at `DEMO_INSTANT` (`2026-11-08T07:00:00Z`).

1. **The reproduction.**
   The IT-Admin invites an off-domain person with no roles.
   At `2026-11-17T07:00:00Z` the first link is `token_invalid`, and `inviteUser` for the address is `email_taken`.
   The IT-Admin resends.
   The stored invitation expires at exactly `2026-11-24T07:00:00.000Z`, the first link is still `token_invalid`, the new one is accepted, and the person logs in.
2. **What it writes, and what it leaves.**
   One pending `user_invited` email.
   A second `user.invited` with the actor's ID, target the person, `at` the pinned instant, and `data` exactly `{ userId, roles: ['requester'], outsideDomains: true }`.
   The user row and the grants (`role`, `granted_by`, `granted_at`) equal a snapshot from before.
   Neither the email row nor the event holds the person's name or address.
3. **Who may**, one case per row:

   | Caller | Roles held | Outside | Result |
   |---|---|---|---|
   | `gc` | `requester` | no | sent |
   | `gc` | `handler` | no | sent |
   | `gc` | `requester` | yes | 403 |
   | `gc` | `it_admin` | no | 403 |
   | `gc` | `handler`, `it_admin` | no | 403 |
   | `it_admin` | `requester` | no | sent |
   | `it_admin` | `requester` | yes | sent |
   | `it_admin` | `handler` | no | 403 |
   | `tenant_admin` | `it_admin` | no | sent |
   | `tenant_admin` | `handler` | yes | sent |

   Every 403 leaves the token hash, the emails, and the events as they were.
4. **A caller who may invite nobody** (`requester`, `handler`, `section_manager`, `outgoing_gc`) is 403, for an invited person and for an unknown ID.
5. **404** for an unknown ID and for an invited person of another tenant, whose link still works afterwards.
6. **409 `invalid_transition`, nothing written**, one case each: `active`, `prepared`, `pending_verification`, `deactivated`, and an invited person cleared by a real `deactivateUser`.
7. **409 comes before the second 403:** the IT-Admin on an `active` handler is 409.
8. **Roles changed since:** invited as `requester`, then `grantRole` `handler` by the Tenant-Admin.
   The IT-Admin is 403; the Tenant-Admin succeeds, and the event's `roles` are `['requester', 'handler']`.
9. **The GC hears nothing** when the Tenant-Admin resends to an invited `handler`: their `role_granted_by_other` notifications and emails do not grow.

**Races**, with the real commands on both sides, `heldOpen`, and `blockedOrSettled`; each asserts `blocked` before it releases.
Park both sides as `resend-tenant-admin-invite.test.ts` does, by holding the person's invitation row; the first command then waits on it holding the user row.

10. **Accept first:** the accept succeeds, the resend is `invalid_transition`, no invitation is left, and one `user.invited` exists.
11. **Resend first, then accept of the old link:** the resend succeeds, the accept is `token_invalid`, and the new link is accepted.
12. **Deactivate first:** the resend is `invalid_transition`; the erased account has no invitation, no email, and one `user.invited`.
13. **Resend first, then deactivate:** both succeed; the account is erased, with no invitation and no pending email, and the new link is `token_invalid`.
    The invitation the deactivation deleted holds the hash of the token the resend queued.
14. **Two resends:** both succeed; one invitation, one pending email whose link is accepted, and three `user.invited`.
15. **A role granted while the GC resends:**
    hold the Tenant-Admin's user row `FOR UPDATE`, so `grantRole` of `it_admin` waits on its `granted_by` key while it holds the invited person's row.
    Start the GC's resend, see both waiting, and release.
    The grant succeeds, the resend is 403, and the old link still works.

`src/users/routes.test.ts`, `POST /users/{id}/invitation/resend`, each answer checked with `assertMatchesContract('resendInvitation', res)`:
- 200, and the body equals `GET /users/{id}` from before the call, status `invited`.
- 401 with no session, 403 for a handler, 404 for an unknown ID and for `nope`, 409 `invalid_transition` for an active person.

**The walks:**
- `test/tenant-isolation.test.ts`: a case `resendInvitation`.
  A's Tenant-Admin calls it for a person B invited: 404 `not_found`, B's token hash unchanged, and no new event or email for that person.
- `test/tenant-read-only.test.ts`: add to `REFUSED`.
- `test/outgoing-gc-read-only.test.ts`: add to the "tenant setup or people" list of `OUT_OF_SCOPE`.
- `test/internal-note-guard.test.ts`: add to `skipped`, with the reason "Sends an invitation again and replies with the person's `User`; the data is not about a request."

`test/profile/check-profile.ts`, in `clockMove`, with no extra move:
- Before the first move, `it@acme.sa` invites `e2e-<uuid>@lawpartners.sa` with no roles, and the check waits for the email and keeps its link.
- After the last move (`2026-11-22T07:01:00Z`, day 15), the kept link is 400; `it@acme.sa` signs in again and resends, 200; the newest link is 204 and the first is still 400.

These must pass unedited: `resend-tenant-admin-invite.test.ts`, `change-tenant-admin-invite.test.ts`, `invite-user.test.ts`, `accept-invite.test.ts`, `deactivate-user.test.ts`, `test/lock-order.test.ts`, `test/lock-strength.test.ts`, `test/import-rules.test.ts`, `test/route-prefixes.test.ts`.

### Guard proof

Remove one guard at a time in `src/users/commands/resend-invitation.ts` only, run its tests, see them fail, and put it back.
Never mutate the shared functions: the operator commands use them too.
Fill in each result from a run that was made, with its count.

| Guard | Mutation | Should fail | Result |
|---|---|---|---|
| `canInviteSomeone` before the transaction | remove the check | 4, unknown ID (404 instead of 403) | 4 of 31 failed: the four callers who may invite nobody |
| `lockInvitedAccount` | read the same columns without a lock | 10 and 12 | 4 of 31 failed: 10, 12, 13 (deadlock, 40P01), and 15 |
| `invited` is required | remove the check | 6 and 7 | 8 of 31 failed: the five cases of 6, 7, 10, and 12 |
| `canInvite` after the lock | remove the check | the 403 rows of 3, 8, and 15 | 6 of 31 failed: the four 403 rows of 3, 8, and 15 |
| roles read after the lock | read them before `lockInvitedAccount` | 15 | 1 of 31 failed: 15 |
| `cancelPendingInviteEmails` | remove the call | 2 and 14 | 2 of 31 failed: 2 and 14 |
| the read-only gate | mark the operation `x-when-read-only: allowed` in the contract | `test/tenant-read-only.test.ts` | 3 of 31 failed: the classification and the suspended and ended walks |
| the queued token is the stored one | queue a wrong token (`${issued.token}x`) | 13 | 4 of 31 failed: 1, 11, 13 (on the hash comparison), and 14 |

Tests 11 and 14 pass without the lock, because replacing the one invitation row already makes the calls queue; they prove the outcome, not the lock.
Test 13 was expected to pass too, but fails: without the lock the resend and the deactivation deadlock.
The results are from 2026-12-30, one run each: of `resend-invitation.test.ts` with the guard removed, and for the read-only gate row of `test/tenant-read-only.test.ts`.

## Acceptance criteria

1. The reproduction, now right: `it@acme.sa` invites `omar@lawpartners.sa`; on day 9 the link is 400 `token_invalid`; `it@acme.sa` sends the invitation again and gets 200; the new link is accepted and Omar signs in; the old link is still 400.
2. A second resend works at once, with no 429, and only the newest link opens.
3. `gc@acme.sa` is 403 for Omar, who is outside the domains, and 200 for a handler invited on `acme.sa`.
4. `it@acme.sa` is 403 for an invited handler and 200 for an invited requester.
5. `handler1@acme.sa` is 403 for an invited person and for an ID that does not exist.
6. After Omar accepts, a resend is 409 `invalid_transition` and he gets no email.
7. `GET /users/{id}` shows the same name, email, roles, and `outsideDomains` before and after.
8. `GET /audit-events` as `gc@acme.sa` shows a second `user.invited` with "Acme IT" as the actor; the stored event holds no name or email.
9. In a suspended or ended company the call is 409 `tenant_suspended` or `tenant_ended`, and the old link is not replaced.
10. A person of another company is 404, and their link still works.
11. `info.version` is 0.28.0, and the operation has no `x-status`.

## Checks

1. The contract is valid:

   ```
   pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml
   ```

2. The narrow tests:

   ```
   pnpm infra:up
   pnpm vitest run --project unit src/users/core
   systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm vitest run --project integration src/users src/organization/commands/resend-tenant-admin-invite.test.ts test/tenant-isolation.test.ts test/tenant-read-only.test.ts test/outgoing-gc-read-only.test.ts test/internal-note-guard.test.ts test/lock-order.test.ts test/contract-coverage.test.ts
   ```

3. The full check, outside VS Code's process tree:

   ```
   systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
   ```

4. The profile's own check, in the order CI uses:

   ```
   docker compose -f compose.e2e.yaml down
   docker compose -f compose.e2e.yaml up --build --wait
   node test/profile/check-profile.ts before-restart
   docker compose -f compose.e2e.yaml down
   docker compose -f compose.e2e.yaml up --wait
   node test/profile/check-profile.ts after-restart
   node test/profile/check-profile.ts clock-move
   docker compose -f compose.e2e.yaml down
   ```

5. The reproduction on a clean start, in one bash shell:

   ```
   docker compose -f compose.e2e.yaml up --wait

   API=http://localhost:3000/api
   MAIL=http://127.0.0.1:58125/api/v1
   PASSWORD='16734950TestUser!'
   login() { # email, optional password
     curl -s -m 10 -D - -o /dev/null -H 'origin: http://localhost:5173' -H 'content-type: application/json' \
       -d "{\"email\":\"$1\",\"password\":\"${2:-$PASSWORD}\"}" "$API/auth/login" |
       grep -io 'watheeq_session=[^;]*'
   }
   as() { # cookie, method, path, optional body
     curl -s -m 10 -w '\n%{http_code}\n' -X "$2" -H "cookie: $1" -H 'origin: http://localhost:5173' \
       ${4:+-H 'content-type: application/json' -d "$4"} "$API$3"
   }
   newest_token() { # address
     local id
     id=$(curl -s -m 10 -G "$MAIL/search" --data-urlencode "query=to:\"$1\"" |
       jq -r '.messages | sort_by(.Created) | last | .ID')
     curl -s -m 10 "$MAIL/message/$id" | jq -r .Text | grep -o 'token=[A-Za-z0-9_-]*' | head -1 | cut -d= -f2
   }
   accept() { # token
     as '' POST /auth/accept-invite "{\"token\":\"$1\",\"name\":\"Omar Haddad\",\"password\":\"a-long-passphrase-for-e2e\",\"locale\":\"en\"}"
   }

   OMAR=$(as "$(login it@acme.sa)" POST /users/invitations '{"email":"omar@lawpartners.sa","name":"Omar Haddad","roles":[]}' | head -1 | jq -r .id)
   sleep 3; OLD=$(newest_token omar@lawpartners.sa)

   E2E_NOW=2026-11-17T10:00:00+03:00 docker compose -f compose.e2e.yaml up --no-deps --wait api
   IT=$(login it@acme.sa)
   accept "$OLD"                                        # 400 token_invalid
   as "$(login gc@acme.sa)" POST "/users/$OMAR/invitation/resend"        # 403
   as "$(login handler1@acme.sa)" POST "/users/$OMAR/invitation/resend"  # 403
   as "$IT" POST "/users/$OMAR/invitation/resend"       # 200, invited
   sleep 3; NEW=$(newest_token omar@lawpartners.sa)
   accept "$OLD"                                        # 400 token_invalid
   accept "$NEW"                                        # 204
   login omar@lawpartners.sa a-long-passphrase-for-e2e  # prints a session cookie
   as "$IT" POST "/users/$OMAR/invitation/resend"       # 409 invalid_transition
   as "$(login gc@acme.sa)" GET /audit-events           # user.invited twice, actor Acme IT

   docker compose -f compose.e2e.yaml down
   ```

## Commits

One pull request, 17 files; every commit passes `pnpm check`.

1. `docs(plan): specify sending an invitation again` - this file.
2. `docs(prd): let an invitation be sent again` - FR-2.2a.
3. `feat(users): send an invitation again (contract 0.28.0)` - the contract, policy, command, route, tests, walks, `design.md`, and `codebase.md` together, because the contract tests and the walks fail on a half.
4. `test(e2e): resend an expired invitation on the moved clock` - `check-profile.ts`, `test-profile.md`, and this file's status line and guard proof.
5. `docs(contract): say exactly when an invitation can be resent` - the review's gaps: the contract, FR-2.2a, and test 13.

## Waits for the owner's explicit ask

- Push and the pull request.
  Its base is `feat/calendar-empty-start` until that branch is merged, then `dev`.
- After the review: a `handoff` issue on `watheeq-front` for 0.28.0 and the test profile change.
  It says: not breaking; the path; no limit, so no 429; the codes and their order; show "Send again" while `status` is `invited`, to a person who may invite those roles.
- A comment on #113, and closing it.
- After the merge and a green CI: the sync commit that moves `contract_sha` in `.product-sync`.

## Out of scope

- Any limit on resending (see "Decided by the owner").
- Changing the invited person's email, name, or roles while resending.
- Showing on the `User` when the invitation runs out or was last sent.
- Resending the link of a `prepared` account.
- The operator's resend and its codes.
- Issues #111, #112, and #114.
