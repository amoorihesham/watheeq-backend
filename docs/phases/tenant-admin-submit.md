# A Tenant-Admin alone cannot submit requests: correct the contract (backend)

Inputs: issue [#114](https://github.com/amoorihesham/watheeq-backend/issues/114), [prd.md](../prd.md) FR-R2, FR-R3, FR-R5, [ADR 0008](../decisions/0008-permissions-and-policy-functions.md), contract [openapi.yaml](../../contracts/openapi.yaml) v0.24.0.
Status: specified 2026-12-30, not built.
Plan: none, this is one small fix.

## Goal

The contract gives one answer to "who may submit a request": a holder of `requester`, `handler`, `section_manager`, or `gc`.
The text changes; no permission and no behaviour changes.

## Decided by the owner

2026-12-30, verbatim: "the tenant admin hold no legal role or permission."

What it means here:
- `tenant_admin` by itself gives no `request.*` permission.
- The contract text is corrected, and the role map stays as it is.
- A person may still hold `tenant_admin` together with `requester`, `gc`, or another role (FR-R3), and then has what those roles give.
- `team.manage` and `audit.read` stay on `tenant_admin` (FR-R5, ADR 0008).

## Root cause

The `inviteUser` description (commit 298496e, 2026-12-10) says every role but IT-Admin includes `request.submit`, while `src/core/permissions.ts` and ADR 0008 give it only to `requester`, `handler`, `section_manager`, and `gc`.

## Read first

- `.claude/rules/contracts.md`: the version rule.
- ADR 0008, the permission catalog: the source of the right answer.
- `src/core/permissions.ts`: the same map in code. Read only.
- `appointGc` in `contracts/openapi.yaml`: its text is already right, and the new sentences must agree with it.

## Files

- change `contracts/openapi.yaml`: the version and three sentences.
- change `src/requests/core/on-behalf.ts`: one comment.
- change `docs/phases/phase-7.md`: one dated correction.
- change `docs/phases/tenant-admin-submit.md`: the status line, when built.

## Exact text

Line numbers are those of commit ac928c7.
Keep the indentation of the text being replaced.

**1. `contracts/openapi.yaml:4`**: `version: 0.24.0` becomes `version: 0.24.1`.
Why: the repo's rule is a patch bump for wording, as in 2e698a9 (0.17.21 to 0.17.22).
Some text-only commits kept their version, but only because it was not released yet (8650447 says so); 0.24.0 is merged and `.product-sync` points to it.

**2. `contracts/openapi.yaml:1960`, `inviteUser`**

From:

```
`roles` empty means the person is a requester; otherwise the account gets exactly the roles listed (every role but IT-Admin includes `request.submit`).
```

To, on two lines:

```
`roles` empty means the person is a requester; otherwise the account gets exactly the roles listed.
`requester`, `handler`, and `section_manager` include `request.submit`; `it_admin` and `tenant_admin` do not, so a person invited with only those two, or one of them, cannot submit requests.
```

**3. `contracts/openapi.yaml:542`, the `createRequest` table**: replace only the words in brackets.

From:

```
one that cannot submit requests (an IT-Admin and nothing else)
```

To:

```
one that cannot submit requests (it holds none of `requester`, `handler`, `section_manager`, and `gc`; for example, only `it_admin`, `tenant_admin`, or `outgoing_gc`)
```

**4. `contracts/openapi.yaml:630`, `lookupRequester`**: replace only the words in brackets.

From:

```
an account that cannot submit requests (an IT-Admin and nothing else)
```

To:

```
an account that cannot submit requests (it holds none of `requester`, `handler`, `section_manager`, and `gc`; for example, only `it_admin`, `tenant_admin`, or `outgoing_gc`)
```

**5. `src/requests/core/on-behalf.ts:47-49`**, the first bullet of the `canBeLoggedFor` comment.

To:

```
 * - An account of the tenant can be the requester if it is not deactivated and may submit
 *   requests through a live role (FR-R2: by permission, never by role name); one that is only an
 *   IT-Admin, a Tenant-Admin, or an outgoing GC cannot.
```

**6. `docs/phases/phase-7.md`**: leave line 124 as it is, and add this line right after it, indented two spaces.

```
  Correction (2026-12-30, issue #114): `tenant_admin` does not include `request.submit` either, so an invitation with only `it_admin`, `tenant_admin`, or both makes an account that cannot submit; the default itself stands.
```

**Not changed: `docs/phases/phase-5.md:105`.**
It says "such as an IT-Admin and nothing else", which is a true example and does not claim to be the only case.

## Steps

1. Make the six edits above.
2. Set this file's status line to `built <date>`.
3. Run the checks below, in order.

## Tests

No new test: every role in question is already pinned, with expected values written by hand.
- `src/core/permissions.test.ts`: the exact permissions of every role, `tenant_admin` and `outgoing_gc` included.
- `src/requests/core/submission.test.ts`, `canSubmit`: both roles are refused every service type.
- `src/requests/core/on-behalf.test.ts`, `canBeLoggedFor`: "a Tenant-Admin" and "an outgoing GC" are refused.

These files must pass unedited.
A test that matches the contract's sentences would check wording, not behaviour, so none is added.

## Acceptance criteria

1. The reproduction gives these answers on a clean profile built from this change, and the contract now says the same:
   - `admin@acme.sa`, who holds only `tenant_admin`, sees `team.manage`, `org.manage`, `users.status`, `roles.manage_admin`, and `audit.read` in `GET /me`, and no `request.submit`.
   - Their `POST /requests` with a valid body is 403 `forbidden`; the GC's identical body is 201.
   - `GET /requesters/lookup?email=admin@acme.sa` as the GC answers `canBeLogged: false`.
   - After they grant themself `requester`, `GET /me` also lists `request.submit` and `request.withdraw_own`.
2. A reader of `inviteUser` can tell that inviting someone with only `tenant_admin` makes an account that cannot submit, and that `handler` or `section_manager` makes one that can.
3. A reader of `createRequest` and `lookupRequester` can tell which four roles make an account loggable, and that a Tenant-Admin or outgoing GC with none of them gets `requester_not_eligible` or `canBeLogged: false`.
4. `inviteUser`, `createRequest`, `lookupRequester`, and `appointGc` agree with the ADR 0008 table.
5. `info.version` is 0.24.1, and the diff has no change to a path, schema, permission, test, or line of running code.

## Checks

1. The old claims are gone. This prints nothing:

   ```
   grep -nE "every role but IT-Admin|IT-Admin and nothing else|IT-Admin who is$" contracts/openapi.yaml src/requests/core/on-behalf.ts
   ```

2. The contract is valid. This reports no errors:

   ```
   pnpm --package=@redocly/cli dlx redocly lint contracts/openapi.yaml
   ```

3. The tests that pin the rule pass:

   ```
   pnpm vitest run --project unit src/core/permissions.test.ts src/requests/core/submission.test.ts src/requests/core/on-behalf.test.ts
   ```

4. The full check passes, outside VS Code's process tree as AGENTS.md says:

   ```
   pnpm infra:up
   systemd-run --user --wait --pipe --quiet --same-dir -E PATH="$PATH" -E HOME="$HOME" pnpm check
   ```

5. The reproduction, for criterion 1.
   Build again, because the image holds the contract, and run the block in one bash shell:

   ```
   docker compose -f compose.e2e.yaml down
   docker compose -f compose.e2e.yaml up --build --wait

   API=http://localhost:3000/api
   PASSWORD='16734950TestUser!'
   login() {
     curl -s -m 10 -D - -o /dev/null -H 'origin: http://localhost:5173' -H 'content-type: application/json' \
       -d "{\"email\":\"$1\",\"password\":\"$PASSWORD\"}" "$API/auth/login" |
       grep -io 'watheeq_session=[^;]*'
   }
   as() { # cookie, method, path, optional body
     curl -s -m 10 -w '\n%{http_code}\n' -X "$2" -H "cookie: $1" -H 'origin: http://localhost:5173' \
       ${4:+-H 'content-type: application/json' -d "$4"} "$API$3"
   }
   BODY='{"serviceType":"legal_opinion","priority":"normal","urgentReason":null,"subject":"Who may submit","description":"Issue 114.","attachmentIds":[],"onBehalfOf":null,"acceptNow":null}'

   ADMIN=$(login admin@acme.sa)
   GC=$(login gc@acme.sa)
   as "$ADMIN" GET /me                                       # 200, no request.submit
   as "$ADMIN" POST /requests "$BODY"                        # 403 forbidden
   as "$GC" POST /requests "$BODY"                           # 201
   as "$GC" GET '/requesters/lookup?email=admin@acme.sa'     # 200, canBeLogged false
   ADMIN_ID=$(as "$ADMIN" GET /me | head -n 1 | jq -r .user.id)
   as "$ADMIN" POST "/users/$ADMIN_ID/roles" '{"role":"requester"}'   # 200
   as "$ADMIN" GET /me                                       # 200, request.submit and request.withdraw_own

   docker compose -f compose.e2e.yaml down
   ```

   The profile's own check, `node test/profile/check-profile.ts before-restart`, runs in CI on the pull request; no promise in `docs/test-profile.md` changes.

## Commits

One pull request to `dev`, 4 files.

1. `docs(plan): specify the Tenant-Admin submit correction` - this file.
2. `docs(contract): say which roles may submit requests (0.24.1)` - the six edits and this file's status line.
   Body: the contract gave two answers for `tenant_admin` (issue 114); the owner decided on 2026-12-30 that it holds no legal permission, which is what ADR 0008 and the code already do.

## Waits for the owner's explicit ask

- Push and the pull request.
- After the review: telling the frontend about 0.24.1, and commenting on and closing #114.
  The answer for slice A2: a person who is only a Tenant-Admin does not hold `request.submit`, so "My requests" stays hidden; keep reading `permissions` from `GET /me`, never the role name.
- After the merge and a green CI: a sync commit that moves `contract_sha` in `.product-sync`.

## Out of scope

- The role map in `src/core/permissions.ts`, ADR 0008, and `prd.md`: all three are already right.
- The text of `appointGc`: already right.
- Issues #111, #112, and #113: separate requests that do not touch this rule.
