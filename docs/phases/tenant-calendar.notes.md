# Tenant calendar: notes

## Flake sightings

- 2026-12-30, T9: one full `pnpm check` failed 4 of 5588 tests, while the e2e profile was being built, started, and checked beside it; the 1-minute load was 17.75 on 12 cores a minute after.
  `src/sweep/delete-due-tenants.test.ts`, describe "the stop after the last retry": "sends each active Owner one urgent email at the stop, and none after it" timed out at 5000 ms, and "that comes with the first failure sends both emails and writes both events" and "runs once more when the stop and the retry time are cleared, and a failure stops it again" failed after it.
  `src/organization/commands/delete-tenant-data.test.ts`: "answers a second run with the same dates and changes nothing" timed out at 5000 ms.
  Not reproduced: the two files alone passed 3 times (slowest test 736 ms) and 6 times beside an image build, and the full run passed 3 times alone and 3 times beside the profile.
  The cause is not known.
  Both files write to the S3 store, which writes to disk, so a stall there is the first thing to check at the next sighting.
