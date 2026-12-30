# Tenant calendar: notes

## Flake sightings

- 2026-12-30, T9: one full `pnpm check` failed 4 of 5588 tests, while the e2e profile was being built, started, and checked beside it; the 1-minute load was 17.75 on 12 cores a minute after.
  `src/sweep/delete-due-tenants.test.ts`, describe "the stop after the last retry": "sends each active Owner one urgent email at the stop, and none after it" timed out at 5000 ms, and "that comes with the first failure sends both emails and writes both events" and "runs once more when the stop and the retry time are cleared, and a failure stops it again" failed after it.
  `src/organization/commands/delete-tenant-data.test.ts`: "answers a second run with the same dates and changes nothing" timed out at 5000 ms.
  Not reproduced: the two files alone passed 3 times (slowest test 736 ms) and 6 times beside an image build, and the full run passed 3 times alone and 3 times beside the profile.
  Likely cause: SeaweedFS, the S3 store, writes to the real disk and stalls when the disk is flooded ([phase-5.notes.md](phase-5.notes.md), 2026-12-02), and both files write to it while the image build writes to the same disk.
  The reviewer of 1d-1 measured a 2 ms write taking 838 ms under a flood.
  The full 5 s was not reproduced, so this is not proven.
  Q9 (2026-12-30), whether tests get their own file store in memory: the owner chose to leave it as it is.
  So do not run `pnpm check` beside an image build.
  When an S3 test times out, look first at whether the disk was busy; with a quiet disk it is another bug.
