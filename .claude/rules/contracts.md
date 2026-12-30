---
paths:
  - "**/openapi.*"
  - "**/*.openapi.*"
  - "**/contracts/**"
---

# API contract standards (OpenAPI)

How the two repos share the contract, and what a `handoff` issue is, is in docs/cross-repo.md.

- The contract is the one source for request and response shapes, error codes, shared limits, and build status.
  The backend edits it; every other side fetches it and never edits it.
- Build status: an operation the backend has not built yet carries `x-status: planned`.
  The PR that builds the operation removes the field, and a backend test fails when the field and the routes disagree.
  Other sides learn what went live by comparing the contract at their `contract_sha` with the new one, not from issues.
- Every contract change bumps `info.version`: patch for wording, examples, and an operation losing its `x-status: planned`; minor for additions; and a breaking change says "breaking" in its version note and its handoff issue.
- A contract change is reviewed before its `handoff` issue opens.
  Why: in Watheeq phase 1 a must-fix found after the handoff became a breaking change for the frontend.
- A limit both sides enforce (a file size, a text length) is one number in the contract, as an `x-` field when the schema can't hold it, with a test on each side.
  Why: the Watheeq contract said "25 MB" (25,000,000 bytes) while the code enforced 25 MiB (26,214,400 bytes).
- Every number, string, and array in a request has a bound in the contract (`maximum`, `maxLength`, `maxItems`, and `uniqueItems` where a repeat is meaningless), and text that reaches a stored record or an audit event has a `pattern`.
  Out-of-range input is a 422, never a 500 or a stored value that breaks a later call.
  Why: Watheeq accepted any SLA length, and a big one made every later request of that type fail.
- When the contract says who holds a permission, name the roles that have it, never the exceptions.
  Why: the contract named an exception for who may submit a request, and issue #114 had to ask whether a Tenant-Admin alone could.
- A promise to the other side (a test profile, seeded accounts, a pinned clock) has a check that fails when the promise breaks.
