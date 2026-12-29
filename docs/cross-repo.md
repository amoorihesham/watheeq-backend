# Working across the Watheeq repos

The product spans two repos: the backend (checked out as `watheeq-api`) and the frontend (`watheeq-front`).
This file is the same in both; change it in both.
Each repo's AGENTS.md names its side, the product docs, the contract, and its peer.

## Who owns what
- The backend owns `contracts/openapi.yaml` and edits it.
  The frontend reads it and never edits it.
- Each side plans and builds only its own work.
  Anything the other side must do or decide goes to it as an issue.

## Build status lives in the contract
- An operation the backend has not built yet carries `x-status: planned`.
- The pull request that builds the operation removes the field.
- An endpoint is live only when the field is gone from the contract on the backend's default branch; never decide it from an issue.

## Issues
Sides talk only through GitHub issues on the receiving repo, created with `gh`.
- `handoff`: a contract version or a shared promise, such as a test profile, changed and the other side must act.
  The body has what changed, whether it breaks anything, an example request and response, and what to do.
  An endpoint going live needs no issue.
- `contract-request`: a side needs an endpoint added or changed.
  The body has the use case, the proposed request and response, and an example.
- `question`: anything else that blocks a side.

The side that acted on an issue closes it, with a comment saying what was done.
Opening an issue on the other repo needs the owner's yes.

## `.product-sync`
Each repo commits this file:
- `last_issue_seen`: the last issue number read
- `contract_sha`: the contract commit this side was last built against
- `phase`: the phase this side is on

## Before planning or building
1. Read `.product-sync`, then the issues on this repo newer than `last_issue_seen`.
   Summarise each in one line; if one changes the current plan, stop and propose the change first.
2. Compare the contract's current commit with `contract_sha`.
   List the operations that changed, and on the frontend the ones that lost `x-status: planned`, because those are now live.
3. Update `last_issue_seen`, and on the frontend `contract_sha`.

## While planning
- Add tasks for every open issue from the other side that belongs in the phase; say which are deferred and why.
- Backend order: contract changes, data and logic, endpoints, then migrations, seed data, and config.
  Endpoints the frontend waits on go first.
- Frontend order: mocks for planned operations, screens, data flow, then the switch to the real API for live operations.
  Mark which tasks run on mocks and which need a live operation.
- Name the place where the two sides are most likely to disagree about the contract, and check it early.

## While building
- Backend: a task that changes the contract edits `contracts/openapi.yaml` first and bumps its version.
  A new operation starts with `x-status: planned`; the task that builds it removes the field and bumps the patch version.
- Frontend: when a task needs something the contract lacks, stop, propose a `contract-request`, mark the task as waiting on it, and take a task that can run on a mock.

## After the slice is reviewed
- Backend: open one `handoff` issue for each contract version the slice changed, never before the review.
  A must-fix found after a handoff becomes a breaking change for the frontend.
- Close the issues the slice fully handled.
- After a merge that changed the contract, and once CI is green, update `contract_sha`.

## At the end of a phase
- Backend: confirm each contract version has its `handoff`, and each built operation lost `x-status: planned`.
- Frontend: list the backend behaviours that were assumed and turned out wrong, and raise an issue for each gap that is left.
- Set `phase` in `.product-sync`.

If a URL is private, read it with `gh api repos/<owner>/<repo>/contents/<path>`.
