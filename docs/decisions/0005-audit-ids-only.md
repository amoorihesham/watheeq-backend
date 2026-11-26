# 0005 - The record of changes stores IDs only

Status: accepted, 2026-11-04

## Context
No tenant role may edit or delete entries in the record of changes (NFR-4, FR-R12).
A person's deletion request must remove their name and email everywhere, including the record of changes, while keeping requests (FR-8.13), and the deletion itself is recorded without the deleted data (FR-8.15).

## Options
- A. Audit events hold only IDs and fixed codes; erasure anonymises the user row and the person's own text.
- B. Audit events copy names and text; erasure searches and rewrites the record.

## Decision
A.
An audit event holds tenant, actor ID, action code, target type and ID, time, and a payload restricted to IDs, enums, numbers, and dates.
No name, email, or free text ever enters an event.
Erasure clears the user's name and email, marks the user as erased, and replaces the text they authored; every view that joins to the user returns `erased: true`, and the frontend shows a translated "deleted user" label.
The database refuses every update and delete on the audit table.

## Consequences
- The record is append-only with no exception path in code.
- Reading an event needs a join to users to show a name; the oversight and history views do that join.
- That join covers the people inside `data` too: the history reply shows each person key as a person reference under a name without the `Id` suffix (`handlerId` is stored, `handler` is shown), from one list in `src/requests/history.ts`, so erasure reaches them with no rewrite (issue #19).
- Changed free text (for example the GC editing a subject in triage, FR-4.3) is kept as requested and confirmed columns on the request, and the event only says that the subject changed.
- Deleting a whole tenant (FR-8.12c) is an operator action outside tenant roles, and is the one path allowed to remove audit rows.
