# Engineering rules

- Every call that leaves the process (HTTP, object storage, mail, another service) has a timeout that fails the call when it passes.
- A decision that is hard to reverse gets a record in `docs/decisions/`.
  Everything else gets a one-line why in the plan.
- When docs and code disagree about what the code does today, fix the docs.
- Write a comment only when it helps to express the behaviour.
- A rule that was broken twice becomes a mechanism: a hook, a setting, a test, or a script.
- A slice is one pull request of at most 40 changed files, not counting lockfiles and generated files.
  Estimate it as its source files, plus one test file per command or query, plus docs and contracts, and cut a slice near 30 before building it.
  A task that changes a shared test fixture counts every test that uses it.
  Why: phase 10 estimated three slices near 30, each went past 40, and cutting one after it was built cost three merges with conflicts.
