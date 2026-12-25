# One origin for the tenant and operator sides (backend)

Status: approved by the owner on 2026-12-25.
The owner decided: the branch `feat/one-origin` is stacked on `feat/phase-12b5-discards`, their uncommitted sketch is stashed, and the work is one PR with no slices.
The PR is therefore larger than the usual limit of 40 files.
Replaces [ADR 0014](../decisions/0014-operator-api-on-its-own-host.md) (operator API on its own host name).

## Goal

One web address serves both sides.
Tenant pages call `/api/*`, operator pages live under `/operator` and call `/op/*`, and the backend picks the side by the path instead of the `Host` header.
Sign-in, sessions, and cookies stay separate for the two sides.

## Decided by the owner, 2026-12-25

- The frontend is one repo, and tenant pages and operator pages share one origin (scheme, host, and port).
- Tenant pages call only `/api`, and operator pages call only `/op`.
- Operator pages live under `/operator`.

## Accepted risk

A script injected into any page of the site can use the session of an operator signed in on that browser, for reads and writes, and an operator reaches every tenant.
The `Origin` check cannot stop it, because tenant pages and operator pages send the same origin.
The two protections against it are in "Deferred hardening" below, each with the moment it is due.

## Exit criteria

- [x] Every route of the app starts with `/api/` or `/op/`, and a test fails when one does not.
  Met: `starts every route of the app with /api/ or /op/` in `test/route-prefixes.test.ts`.
- [x] A path without a prefix, such as `/auth/login`, is 404.
  Met: `answers 404 for a path without a prefix, with or without an Origin` in `src/app.test.ts`.
- [x] A tenant session gets 401 on `/op/me`, and an operator session gets 401 on `/api/me`.
  Met: `refuses each side the session of the other, under either cookie name` in `src/app.test.ts`.
- [x] A state-changing call on either prefix with a missing or foreign `Origin` is 403 `origin_not_allowed`, sign-in included.
  Met: `refuses every state-changing operation under $prefix from a missing or foreign Origin` in `src/app.test.ts`.
- [x] A suspended tenant's write is 409, while `POST /op/tenants/{id}/resume` still works.
  Met: `refuses the requester a new request while suspended and accepts it after the resume` in `test/suspend-resume.test.ts`.
- [x] Each cookie is set and cleared with its own path, `/api` or `/op`.
  Met: the sign-in and sign-out cookie cases of `src/auth/routes.test.ts` and `src/operators/operator-routes.test.ts`.
- [x] Every operator email links to a page under `/operator`.
  Met: `%s is delivered with the link under /operator, in both languages` in `src/sweep/send-due-operator-emails.test.ts`, one case per template.
- [x] The app starts with `APP_BASE_URL` as its only origin setting, and answers under any `Host` header.
  Met: `returns every value as written, with the port as a number` in `src/platform/config/config.test.ts`, and `answers under any Host header` in `src/app.test.ts`.
- [x] `pnpm check`, the phase demos, and the e2e profile check pass.
  Met: on 2026-12-25 `pnpm check` passed, with the phase demos of `test/demo/` in it, and `test/profile/check-profile.ts` passed before and after a restart.
  A seeded tenant user also signed in, reloaded, and signed out in a browser through a proxy that keeps the `/api` prefix.

## Design

| Subject | Now | After |
|---|---|---|
| Choosing the side | `Host` header | Path prefix, one Fastify scope per side |
| Session hook | Tenant hook skips the operator host | Each hook is registered only in its own scope |
| Read-only gate | Skips the operator host | Registered only in the `/api` scope |
| `Origin` check | Two checks, two origins | One check for the whole app against `APP_BASE_URL` |
| CORS | One allowed origin per host | None; no other origin needs to read a reply |
| Cookie path | `/` for both | `/api` and `/op` |
| Operator email link | `OPERATOR_APP_BASE_URL` + path | `APP_BASE_URL` + `/operator` + path |

`src/app.ts` after the change:

```ts
const app = createHttpApp({ now: deps.now, logger });
app.register(cookie);
registerOriginCheck(app, deps.config);
app.register(async (scope) => {
  registerSessionHook(scope, deps);
  registerReadOnlyGate(scope, deps);
  // every tenant feature's routes
}, { prefix: '/api' });
app.register(async (scope) => {
  registerOperatorSessionHook(scope, deps);
  // both operator route files
}, { prefix: '/op' });
```

Why each choice:

- The backend owns the prefix and no proxy strips it, so a path means the same thing in the browser, the proxy, the logs, and the code.
- The contracts keep their paths as written (`/auth/login`), and only `servers.url` changes, so no operation is edited.
- `/operator` is added when an email is sent, not stored in `link_path`, so emails already queued get the right link and no data changes.
- `registerOperatorSessionHook` is called in `app.ts` and no longer in `operator-routes.ts`.
  Calling it in both stops the app at startup with `FST_ERR_DEC_ALREADY_PRESENT`.
- The cookie paths keep each cookie off the other side's calls; they do not stop an injected script.
- `@fastify/cors` is removed, since nothing uses it.

## Tasks

Each task is one commit that passes `pnpm check` on its own.
Old and new paths answer side by side only between T2 and T5, inside this branch, so the tests can move in reviewable commits.

- [x] T1 Decision record - done when: `docs/decisions/0018-one-origin-split-by-path.md` states the choice, the accepted risk, and what would reverse it (a customer security review that asks for a separate operator address); ADR 0014 says it is replaced; this plan is committed / needs: none.
- [x] T2 New paths next to the old ones - done when: every tenant route answers at `/api/<path>` and at `<path>`, and every operator route at `/op/<path>` and at `<path>`, each on its present host and with the same hooks; `registerOperatorSessionHook` is called in `src/app.ts` and not in `operator-routes.ts` / test: `src/app.test.ts` gets a 401 without a session on `/api/me`, `/me`, and `/op/me` / needs: T1.
  Mutation check: with `registerOperatorSessionHook` removed from `src/app.ts`, the two `/op` session cases of `path prefixes` in `src/app.test.ts` failed.
- [x] T3 The tests in `src/` call the new paths - done when: no test in `src/` calls a route without its prefix, except the platform tests that register stand-in routes; email links in expectations are unchanged; every test that expects 404 was read by hand / needs: T2.
- [x] T4 The tests in `test/` call the new paths - done when: the same holds for `test/`, the demos (the prefix is added once, in `test/support/demo-server.ts`), and `test/profile/check-profile.ts` / needs: T2.
- [x] T5 One origin instead of two hosts - done when: only the prefixed paths answer; `hosts.ts`, its test, and `@fastify/cors` are gone; one `Origin` check in `src/platform/http/origin-check.ts` covers the whole app; `API_HOST`, `OPERATOR_API_HOST`, and `OPERATOR_APP_BASE_URL` appear nowhere in `src/`, `test/`, `.env.example`, or the compose files; the e2e healthcheck asks `/api/me`; operator emails link to `APP_BASE_URL` + `/operator` + the stored path, since their old base goes with the config / test: `src/sweep/send-due-operator-emails.test.ts` expects the new link for every template; `test/host-constraints.test.ts` becomes `test/route-prefixes.test.ts`, and `src/app.test.ts` covers the shared `Origin` check, a path without a prefix (404), and each side refusing the other's cookie / needs: T3, T4.
  Mutation check, each guard removed alone from `src/app.ts` and restored:
  `registerOriginCheck` failed both `refuses every state-changing operation` cases of `src/app.test.ts`.
  `registerSessionHook` and `registerOperatorSessionHook` each failed `answers 401 without a session on every route not marked public` in `test/route-prefixes.test.ts` and the session cases of `src/app.test.ts`.
  `registerReadOnlyGate` failed `test/suspend-resume.test.ts`.
  A `/health` route added outside both scopes failed `starts every route of the app with /api/ or /op/`; an `/api/health` route there failed the 401 test.
  Added after review, each in `test/route-prefixes.test.ts` and restored:
  a public `/api/debug` route in `src/app.ts` failed `has exactly the built operations of the two contracts, each under its side` and `makes public only the routes listed by hand`;
  `registerNotificationsRoutes` also called in the `/op` scope of `src/app.ts` failed `has exactly the built operations of the two contracts, each under its side`;
  `security: []` on `getMe` in `contracts/openapi.yaml` failed `makes public only the routes listed by hand`.
- [x] T6 Contracts - done when: `operator.yaml` 0.12.0 has the server URL `/op`, the `/operator` email links, and no host rule; `openapi.yaml` 0.23.0 has the server URL `/api` / test: the contract tests stay green / needs: T5.
- [x] T7 Cookie paths - done when: sign-in sets and sign-out clears each cookie with its own path, `/api` or `/op` / test: the `Set-Cookie` header in both route test files / needs: T5.
- [x] T8 Docs - done when: `docs/codebase.md`, `docs/design.md`, `docs/operator-design.md`, `docs/test-profile.md`, and the deployment checklist in `docs/roadmap.md` describe one origin; the plans of finished phases stay as history / needs: T7.
- [x] T9 Check end to end - done when: `pnpm check`, the phase demos, and the e2e profile check pass, and a browser signs in as a tenant user through the frontend's proxy / needs: T8.
  The operator half of the browser check waits for the frontend's operator pages; until then `test/demo/phase-10.test.ts` covers it over HTTP.

## Frontend work

It goes to `watheeq-front` as a `handoff` issue, created when the owner says so.

- Stop stripping `/api` in the Vite proxy, and add `/op/` without stripping it.
  The key must be `/op/`: Vite matches by the start of the path, so `/op` also catches the page `/operator`.
- Update frontend ADR 0001, which says the proxy strips the prefix.
- Load the `/operator` pages as separate chunks, so tenants do not download them.
- Give the operator pages their own API client, generated from `operator.yaml`, and their own sign-in state.
- Serve the operator email pages at `/operator/enrol`, `/operator/relink`, `/operator/login`, and `/operator/tenants/<id>`.

## Rollout

- The PR breaks a frontend that still strips `/api`, so the backend merge and the frontend's proxy change go in together.
- The branch is stacked on `feat/phase-12b5-discards`, so that branch's PR merges before this one.
- This plan assumes nothing is deployed yet, since the roadmap still lists its "Before the first deployment" steps; the owner confirms it before the merge.
- A developer deletes the three removed variables from `.env` and signs in again.

## Risks

- A test line changed by the mechanical edits in T3 and T4 could hide a real failure, for example a test that expects 404 and now gets it because its path lost the prefix.
  Guard: T3 and T4 read every test that expects 404 by hand.
- A route registered outside both scopes would have no session check.
  Guard: the prefix test of T5 reads every registered route.
- The branch is cut from `feat/phase-12b5-discards`, which is not merged, because the phase 12 tests use the old hosts too.
  It merges after phase 12.

## Deferred hardening (each with the trigger that brings it back)

- Content-Security-Policy, a header that lets the browser run only our own scripts: before the first deployment, in the server that serves the pages.
  The roadmap already notes the hash it needs for the inline theme script.
- A fresh authenticator code for suspending or ending a tenant, inviting an operator, and changing an operator's role: before the first real customer.
  It changes the operator contract, so it gets its own plan.
- `trustProxy` set to the real proxy's address: at the first deployment, already on the roadmap checklist.
  No proxy sends the client's address before then, so setting it now would change nothing.
