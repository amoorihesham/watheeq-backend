---
paths:
  - "**/migrations/**"
  - "**/*.sql"
  - "**/db/**"
  - "**/database/**"
  - "**/prisma/**"
  - "**/drizzle/**"
---

# Database standards (PostgreSQL)

These rules assume PostgreSQL and a relational schema.
On another database, apply the ideas but check each lock and constraint statement against its documentation first.

## Concurrency
- A command that reads a row and then writes based on what it read locks that row first (`SELECT ... FOR UPDATE`), or relies on a constraint that makes the second writer fail.
  Prove the lock with a race test that fails when only this command's lock is removed (see the testing standards).
- Lock a row that other tables reference with `SELECT ... FOR NO KEY UPDATE`, not `FOR UPDATE`, unless the write changes its key.
  `FOR UPDATE` blocks the `FOR KEY SHARE` lock that every foreign key insert takes on the row it points at, so a lock on a user row deadlocks with any audit event, notification, or message about that user.
  Why: three Watheeq role-change deadlocks in phase 7.
- After any slow step outside the transaction (password hashing, a network call), check the state again inside the write.
  Why: a Watheeq login whose password check overlapped a password reset could still open a session.
- A shared clean-up job claims rows with `FOR UPDATE SKIP LOCKED`, so it never makes unrelated callers wait.
- Write one lock order by table (for example users, then requests, then sections) and follow it in every command, whatever row it starts from.
  A command that starts from a child row but acts on another parent row reads the child without a lock, locks the parent, then locks the child and judges again.
  Why: Watheeq phase 9, `changeRequester` and `reassignRequest` deadlocked with the GC handover.
  A command that starts from a parent row (a user, a section) and touches child rows (requests) never waits on them; it claims them with `SKIP LOCKED` or reads them without a lock.
- A row lock taken through a `WHERE` on a column that changes does not wait for a row about to match; it cannot guard against a concurrent move into the set.
  Why: Watheeq phase 8, two deadlocks and a lock that guarded nothing (slice D1 review).
- A row kept after its parent is deleted gets a state that every path that reuses it refuses; clearing the link alone lets a client attach it again by ID.
  Why: Watheeq phase 9, a deleted request's files could be attached to a new request.
- A constraint violation that means "our own guard failed" stays a 500, a visible defect; never map it to a friendly 4xx that hides the bug.

## Rules live in the database
- A rule the code depends on is also a constraint: unique, partial unique, check, or foreign key.
- In a shared-table multi-tenant schema, every join states the tenant, not only the first table.
  Why: a Watheeq download lookup joined a message by ID alone.

## Lists
- Every list query orders by a unique tie-breaker (the ID) after its sort keys.
- A list and its count use one shared filter function, so the count always equals the list.

## Migrations
- Migrations only move forward; never edit, renumber, or delete one that has run anywhere.
  Why: renumbering migrations drifts every database that already ran them.
- Once deployed, removing a column takes two releases: stop using it, deploy, then drop it.
