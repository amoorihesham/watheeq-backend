# Phase 1 - Notes for the retro

## Fixed: the first S3 write after the stack starts timed out

- Seen during T4a: right after `docker compose up -d --wait` (or a restart of `s3`), the first `PutObject` in `src/platform/storage/s3.test.ts` hung past vitest's 5 second timeout; every later write took 2 to 3 ms.
- Measured: the first write took 13.2 seconds, the next three 3, 2, and 2 ms.
- Cause: for about 13 seconds after it starts, the SeaweedFS master answers `/dir/assign` with 503 `master is warming up, topology is still loading`, even though it is already the leader and its volumes are listed.
  Every S3 write first asks the master for a file ID, so the gateway holds the write until the warm-up ends.
  The old healthcheck only checked that the gateway answers and the bucket folder exists, so compose called the store healthy before it could accept a write.
- Fix (`compose.yaml`): the healthcheck also calls `/dir/assign`, so `--wait` returns only once writes can succeed.
  An assign only reserves a file ID and writes no data.
- Verified: after a restart, compose waits about 17 seconds and the first write takes 26 to 28 ms; after `compose down` and `up`, `pnpm check` passes on the first run.
- Lesson: a healthcheck should prove the operation the tests depend on (a write), not just that the process is up.

## Resolved: docs and contract disagreed on two refusal codes

- `codebase.md` section 5 gave `unauthenticated` as the code for a wrong password at login; the contract says `invalid_credentials`.
  The section now follows the contract.
- The contract answers a bad verification token with 400 `token_invalid`, but section 5 had no kind for 400.
  The owner decided the contract is the truth: the kind `bad_request` (400) was added, and the error handler answers Fastify's unreadable-body errors from the same table.

- T5: `pnpm vitest run src/core/...` fails with `ECONNREFUSED` when the local stack is down, because the global setup always builds the template database, even for pure `core` unit tests with no database.
  The engine's tests (T6, T7) should run without Docker; a separate vitest project for `core`, or a lazy template build, would fix it. Needs a decision, so left for the retro.

## Open: `kysely-codegen` column overrides crash under TypeScript 7

- Seen during T8: any `overrides.columns` entry makes `kysely-codegen` 0.20.0 throw `Cannot read properties of undefined (reading 'Latest')` while parsing the type, and it then writes the raw text unchecked.
- Cause: its type-expression parser calls the TypeScript compiler API, which the native TypeScript 7 package does not expose the same way.
- Worked around by not using overrides (the one place that wanted one, `work_days`, is narrowed in code).
  Revisit if a later table needs an override: pin a TypeScript 5 dev copy for codegen, or wait for a codegen release that supports 7.
