# 0002 - One deployable, one process

Status: accepted, 2026-11-04

## Context
The backend has two kinds of work: the API that answers users, and a sweep loop that runs every minute to fire escalation alerts (NFR-8) and send queued emails (NFR-9).
One developer builds and runs it, at pilot scale of 10 handlers and 500 requesters (NFR-10).
The frontend is a separate deployable in its own repo.

## Options
- A. One deployable, one process: the API starts the sweep loop at boot.
- B. One codebase and image, two processes: `api` and `worker` started with different commands.
- C. Separate services for API, worker, and notifications.

## Decision
A.
The sweep loop lives in its own entry module that the API process imports and starts, so moving to B means adding a second start command and no code change.

## Consequences
- One process to run locally and in production, one base URL for the frontend.
- A slow sweep shares Node's single thread with the API; at pilot scale a sweep takes milliseconds.
- Move to B when a sweep takes more than about 1 second, or when a second API instance is needed.
- Sweep work stays idempotent (unique rules in the database), so two loops running at once never double-fire an alert.
- C is not considered until separate teams own separate parts.
