# Phase 1 - Notes for the retro

## Flaky: the first S3 write after the stack starts times out

- Seen during T4a: right after `docker compose up -d --wait` (or `docker compose restart s3`), the first `PutObject` in `src/platform/storage/s3.test.ts` hangs past vitest's 5 second timeout; a run about 10 seconds later passes.
- Reproduced twice with a restart followed by an immediate test run.
- The compose healthcheck checks the gateway and the bucket folder, so it reports healthy before SeaweedFS can accept a write.
- A write-based probe through the filer (`wget --post-data`) answered 500 for 20 seconds in a row, so the fix is not a one-liner.
- Fix to decide: a healthcheck that performs a real write, or a warm-up write in the test global setup.
  Either one must make `pnpm check` pass right after `compose up`, since T24 runs the demo that way.

## Docs and contract disagree on two refusal codes (found in T4a, matters for T11 and T13)

- `codebase.md` section 5 gives `unauthenticated` as the 401 code for a wrong email or password at login; the contract's login 401 says `invalid_credentials`.
  The contract wins on the wire, so section 5's example should change before T13.
- The contract answers an unknown, used, or expired verification token with 400 `token_invalid`, but section 5's kind table has no kind for 400.
  T11 needs either a new kind (for example `bad_token` mapped to 400) or a contract change to 422 or 404; this is a decision for the owner.
