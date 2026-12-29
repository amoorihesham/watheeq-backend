---
paths:
  - "**/Dockerfile*"
  - "**/*.Dockerfile"
  - "**/compose*.y*ml"
  - "**/docker-compose*.y*ml"
---

# Container standards

- Every container gets its own init process as PID 1, separate from the main service: `init: true` in compose, `--init` with `docker run`, or `tini` as the entrypoint in a Dockerfile.
  The service must never be PID 1 itself.
  Why: PID 1 adopts every orphaned process in the container, such as a healthcheck's command left behind when its shell is killed at the timeout.
  Postgres as PID 1 treats an adopted process exiting with an error as a crashed backend and restarts, dropping every connection (Watheeq phase 2, T3); other services may leave zombies or ignore stop signals.
- A healthcheck proves the operation the dependents need, not just an open port: for object storage, a write.
  Why: Watheeq's S3 store was called healthy because its gateway answered, before it could accept a write, and tests failed against it.
- A throwaway test database (PostgreSQL) keeps its data in memory (tmpfs) with `fsync` off, on its own server, never on the dev database's server.
  Why: on a disk volume, another program flooding the disk stalled `CREATE DATABASE` for up to 57 seconds and failed every test file at once.
