# 0010 - Stack: Node 26, Fastify, Kysely, Postgres 18

Status: accepted, 2026-11-04

## Context
The owner is a full-stack Node.js engineer, so the stack stays in Node.
The contract validates input at runtime (ADR 0009).
The hardest database pieces are SQL-shaped: composite foreign keys (ADR 0003), a partial unique index for exactly one active GC (FR-R8), the append-only audit trigger (ADR 0005), the sweep's advisory lock, and the median time to accept (FR-7.1).
Everything must run on portable building blocks (ADR 0001).

## Options
- HTTP framework: Fastify; Express 5; Hono.
- Database access: Kysely with plain SQL migrations; Drizzle; Prisma.

## Decision
- Node 26 LTS, TypeScript, pnpm.
  Moved from Node 24 on 2026-12-10, once Node 26 became LTS.
  The version is set once, in `engines` in package.json, as a single-major range; CI reads it from there, and test/toolchain.test.ts holds the Dockerfile to the same major.
- Fastify, because it validates with JSON Schema natively, the format OpenAPI uses, and ships structured logging.
- Kysely with `pg` and plain SQL migrations, because every hard constraint is written directly in SQL and queries stay composable for the visibility builder.
- Postgres 18, for the built-in `uuidv7()`.
- No library for password hashing (`node:crypto` scrypt), IDs (Postgres), or dates (`Intl`; Asia/Riyadh has no daylight saving time).
- `nodemailer` for SMTP, `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` for S3-compatible storage.
- `vitest` for tests against a real Postgres, never mocks; `@biomejs/biome` for lint and format.
- Docker Compose locally: Postgres 18, Mailpit, and an S3-compatible server confirmed at setup.

## Consequences
- Fastify and Kysely are expensive to replace; mail and storage sit behind one module each and are cheap to replace.
- Joins are written by hand; SQL stays readable and performance predictable.
- If the Saudi provider lacks Postgres 18, UUIDv7 moves into the app with one small library; nothing else depends on version 18.
- Express was set aside despite familiarity, because contract validation would need an extra layer; Prisma was set aside because the trigger, lock, composite relations, and median all need raw SQL.
