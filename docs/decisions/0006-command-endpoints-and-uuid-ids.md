# 0006 - Command endpoints for state changes, UUIDv7 IDs

Status: accepted, 2026-11-04

## Context
A request is a state machine: each action (accept, reject, move, approve, close) has its own permission, required data, and audit code (FR-4.x, FR-5.x).
The contract is what the frontend builds against, so rules it cannot express are rules the frontend learns from runtime errors.
One system holds many tenants, and nothing in a URL should reveal another tenant's volume or make its identifiers guessable (NFR-3).

## Options
- State changes: one command endpoint per action (`POST /requests/{id}/reject`); or a generic `PATCH /requests/{id}` with a status field.
- IDs: UUIDv7 plus a per-tenant human reference; or sequential integers.

## Decision
- Every state change is its own `POST` command endpoint with its own request schema.
- Every ID is a UUIDv7; people see a separate per-tenant reference such as `2026-0042` (FR-2.8).
- Contract conventions, fixed with this decision:
  - a resource the caller may not see returns `404`, never `403`, so an investigation's existence never shows (FR-R11);
  - `403` means the caller can see the resource but may not perform the action;
  - `409` means the action breaks a state rule (for example a stage skip);
  - errors use RFC 9457 problem details with a stable `code`, and the API never sends display text (NFR-5);
  - every response key is always present, with `null` for no value;
  - times are ISO 8601 in UTC, calendar dates are plain dates, and Hijri display is the frontend's job (NFR-6);
  - responses for requesters never contain deadlines (FR-2.9);
  - each request response lists the caller's `allowedActions`, computed by the server.

## Consequences
- The contract states each action's required fields, so the frontend cannot send a rejection without a reason.
- The endpoint count grows with the number of actions, and each maps one to one to a permission and an audit code.
- IDs are longer in URLs; UUIDv7 keeps time order, so indexes stay compact.
- The frontend never re-implements permission or stage rules; it shows buttons from `allowedActions`.
