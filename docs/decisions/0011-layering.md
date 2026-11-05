# 0011 - Feature folders with routes, commands, queries, and a pure core

Status: accepted, 2026-11-05

## Context
One process has two entry points, HTTP and the sweep loop (ADR 0002), plus operator scripts such as the seed and the tenant export.
All of them perform the same actions: an escalation fired by the sweep and a stage move made by a handler both write a change, an audit event, and an outbox email in one transaction.
The clock engine must be a pure function over facts, tested to the minute against NFR-7 (design section 7).
Policies must give the same answer for `allowedActions` and for the check before a command (ADR 0008).
Postgres and Kysely are fixed and expensive to replace (ADR 0010), and tests run on a real database.
One developer builds it now, a second may join, and the codebase should live for years.

## Options
- A. Two layers per feature: HTTP handlers that query with Kysely and call pure rule functions ("functional core, imperative shell").
- B. Feature folders, each with `routes` (HTTP), `commands` (use cases that own the transaction), and `queries` (Kysely functions), around a pure core of rules.
- C. Full hexagonal ("ports and adapters"): the core declares interfaces for storage, mail, and time, implemented by adapters and wired by injection.

## Decision
B.
- `routes` know HTTP and nothing else: they turn a request into plain input, call one command or read, and map the result to the contract.
- `commands` know no HTTP: each one opens the transaction, loads through the visibility builder, calls the policy, applies the core rule, writes, and appends audit and outbox rows.
- `queries` are plain functions that take a Kysely instance or transaction; there is no repository interface.
- The core (stage definitions, clock engine, permission map, policies) imports nothing from Fastify, Kysely, Node I/O, or the real clock.
- Imports point one way: routes to commands, commands to queries and the core, the core to nothing.
- A feature never imports another feature's `queries`; it calls that feature's commands or exported reads.
- A lint rule enforces these imports, so a second developer cannot break them unnoticed.

## Consequences
- HTTP, the sweep loop, and operator scripts share one implementation of every action.
- The clock engine and policies are tested as pure functions, in milliseconds, with no database.
- Each feature carries one more file than option A, and each route makes one thin call into a command.
- A was rejected because the order of work per action would live in HTTP handlers and be copied into the sweep loop and scripts.
- C was rejected because its interfaces protect against replacing Postgres, which ADR 0010 rules out, and against mocking storage, which the tests never do.
- Revisit if a feature's commands start calling each other in chains; that is the sign a feature boundary is wrong, not that more layers are needed.
