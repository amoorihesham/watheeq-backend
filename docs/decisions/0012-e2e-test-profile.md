# 0012 - The e2e test profile is a versioned interface the backend owns

Status: accepted, 2026-11-26; amended 2026-12-28

## Context
The frontend's end-to-end suite runs against a real backend (issue #21).
A deterministic run needs backend internals: the clock pin, the seed, the migration step, the mail sink.
If the frontend scripted those, any change to how the backend starts would break the frontend's CI with no contract change to warn it.
The clock pin freezes time, so every time window (login failures, verification resends) stops moving; data kept across runs would pile up in those windows for good.

## Options
- A. The frontend starts the backend itself from its docs and scripts: no work here, but the frontend depends on backend internals.
- B. The backend owns a profile: one compose file, a documented page of promises, versioned by commit, checked in the backend's CI.
- C. As B, but delivered as a published image tagged per version, which the frontend pulls.

## Decision
B.
- `compose.e2e.yaml` starts API, Postgres, S3, and Mailpit with one command, built from this repo's `Dockerfile`.
- Every start is fresh: Postgres and S3 keep data in memory, and a one-off service migrates and seeds before the API starts.
- `docs/test-profile.md` lists what the frontend may rely on: addresses, the pinned instant, accounts, service types, mail.
- The version is the backend commit the frontend records as `contract_sha`, so contract and profile move together.
- A change to a promise is recorded on that page and announced with a `handoff` issue, like a contract bump.
- `test/profile/check-profile.ts` checks every promise in CI on every pull request.

## Consequences
- The backend can change how it boots, migrates, or seeds without touching the frontend, as long as the page's promises hold.
- The frontend's CI builds the API image from source (about a minute) and needs read access to this private repo.
- Two dev-only settings exist for the profile: `WATHEEQ_NOW` and `SWEEP_INTERVAL_MS`; both are refused unless `NODE_ENV` is development or test.
- The clock moves during a run by recreating only the API container with a later `E2E_NOW` (issue #106), not through an address in the API: the server gets no route that changes time, and the price is about 4 seconds a move and Docker access for the suite.
- The profile's API port (3000) equals `pnpm dev`'s, so the two do not run side by side locally.
- A was rejected because it is the coupling issue #21 asks to remove.
- C was deferred, not rejected: a published image needs a registry and a publish workflow, which the first deployment (after phase 9) brings anyway.
- Revisit when the first deployment adds an image registry (move to C), or when the frontend needs attachment downloads (the profile then needs a storage address the browser can reach).

## Amendment, 2026-12-28
The frontend needs attachment downloads (issue #101), so the second "revisit when" above is met and no longer open.
The profile publishes the storage server's S3 port on 127.0.0.1 (58433, or `E2E_S3_PORT`) and signs download links for that address with `S3_PUBLIC_ENDPOINT`.
The API's own calls to storage stay inside the compose network.
The first "revisit when", an image registry, still stands.
