---
paths:
  - "**/*.test.*"
  - "**/*.spec.*"
  - "**/test/**"
  - "**/tests/**"
  - "**/__tests__/**"
  - "**/e2e/**"
  - "**/vitest.config.*"
  - "**/playwright.config.*"
---

# Testing standards

## A test must be able to fail
- A test that proves a guard (a lock, a permission check, a visibility filter, a validation) must be seen to fail without it.
  Remove only that guard, run the test, see it go red, put the guard back.
  Remove it from code that only this path runs: removing a lock inside a function another command also calls proves nothing about this command.
  Name the guard and the file it lives in, in the test's name or a comment.
  Why: three Watheeq race tests passed without their lock (an earlier lock hid the missing one, or the mutation removed a shared lock).
- A behaviour that rests on the browser's own rules (fetch, downloads, cookies, tabs) runs once in a real browser before it is called done.
  Why: Watheeq phase 3, no action was ever sent again after signing back in; every simulated browser test passed, because only a real browser refuses that `fetch` call.
- A race test never catches the timeout of the helper that waits for the lock; a missing lock must fail the test, not be swallowed.
  Why: a Watheeq race test could pass on a slow run without proving anything.
- An expected value is written by hand, never computed with the code under test.
  Use a table of cases a person can check.
  Why: a policy table test computed its expected values with the policy's own formula, so it agreed with every bug.
- A test that scans or blocks something first asserts that it saw real input, in every place it checks.
  Why: a Watheeq frontend scan read a CSS import that the test runner stubs as an empty string, and had checked nothing since phase 1; the Watheeq erasure walk checked 4 of 8 columns before erasing, so a column never cleared would have passed.
- A race test uses the real commands on both sides; a stand-in transaction can reach states no command can and miss the real risk.
- A guard with more than one caller is proven at each caller, and the result goes in the phase notes: the guard, the caller, and the test that failed.
  Why: in phase 10, four slices reached review with a guard never proven at its caller.
- Record a mutation result only from a run you did, with its count.
  Why: Watheeq phase 9, a stand-in race test missed erasing a just-activated user, and one mutation line claimed 5 of 5 runs that were never made.

## A test checks only what it created
- Filter by the test's own tenant, user, ID, or storage prefix; never assert on a whole shared resource (a mailbox, a bucket, a table).
  Why: one leftover upload from a killed run failed 167 full runs in a row.
- Tests use their own resources (a test database, a test bucket), emptied at the start of each run, never the dev ones.
  Why: tests wrote 8.8 GB into the Watheeq dev bucket in two and a half weeks.
- A test that proves "X behaves as before" runs on a fixture that cannot drift, never on the shared default fixture, which later phases extend.
  Why: Watheeq phase 8 seeded a section into the shared tenant, and the "a tenant without sections" proof kept passing while proving nothing.

## Deterministic
- Pin the clock; never read the real time in a test.
- Every list query the test reads has an order with a unique tie-breaker.
- No sleeps: wait for a condition with a timeout, not for a fixed time.
- Mock only at a boundary you don't own; rules that live in the database are tested against a real database.

## A flake is a bug
- Never rerun until green, and never raise a timeout without finding why it was hit.
- Loop the full run with logs kept until the failure reproduces, then find the root cause.
- Write each sighting to the plan's notes file: date, machine load, and the failing test names.
  Why: Watheeq's load timeouts were two separate bugs (a slow disk under the test database, and full-cost password hashing), found only by looping with logs.
