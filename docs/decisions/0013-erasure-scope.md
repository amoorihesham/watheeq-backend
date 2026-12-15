# 0013 - Erasure scope

Status: accepted, 2026-12-15

## Context
FR-8.13 lets the GC replace a person's personal data with "deleted user" while the requests stay as company records.
ADR 0005 promised that erasure clears the user row and "the text they authored", but did not say which columns that covers or who may be erased.
Data erased under one rule cannot be brought back if the rule narrows later, so the scope is recorded here.

## Options for what is erased
- A. The user row (name, email, password), the text of the messages the person wrote, and the file names on their messages.
  Request subjects, descriptions, and files stay.
- B. A, and also the subject, description, and urgent reason of every request the person filed.
- C. B, and also the files the person uploaded.

## Options for who may be erased
- A. A person who is not `active` (deactivated, prepared, invited, or pending verification); an active user is refused with 409 `user_active`, and an admin deactivates them first.
- B. Erasure deactivates the person in the same step.

## Decision
Scope A, and who A.
- Erasure clears the user row, sets `erased_at`, deletes the person's role grants, sessions, invitations, reset and verification links, pending emails, notifications, and lookup counts, and deletes the rate-limit rows that hold their email.
- The body of every message the person wrote is set to null (migration 0017 allows it), and the name of every file attached to their messages becomes the fixed text `deleted`.
- Request subjects and descriptions, and the stored files, stay: FR-8.13 calls requests company records, and a closed contract is the company's.
- A second path clears a person's data: deactivating someone who never finished sign-up, by an IT-Admin or Tenant-Admin, with no erasure decision row; it clears the same personal data, including the rate-limit rows that hold their email.
  The cleared address is free: it may come back as a new account by a new invitation, by a request logged for it, or by signing up again on a registered domain (the company's domain list is the control, no list of refused addresses).
- A person who is `active` is 409 `user_active`.
  Deactivation hands their open work to the GC, and erasure cannot be undone, so it never is the step that also ends someone's job.

## Consequences
- A name the person typed into a request subject or description survives, and so does their name written by someone else in their own message.
  The contract and the design say so; the demo seeds no such text.
- The GC can still reach a deeper erasure later only by a new decision; narrowing the scope later would leave already erased data erased.
- Two steps by two roles for a leaver (an admin deactivates, the GC erases), and one new problem code.
- A test lists every `text`, `varchar`, `text[]`, and `jsonb` column and fails when one is not classified as erased, company record, or never personal, so a column added later cannot silently keep a person's data.
- Backups keep erased data until they expire after 25 days (ADR 0001).
- B (for the scope) was rejected because the company loses what a request was about; C because a signed contract on a closed request would disappear.
  Deciding the other way for who is erased was rejected because a wrong click would remove a working colleague's account with no undo.
- The record of changes is untouched: it holds IDs and codes only (ADR 0005), and an erased person shows as `erased: true`.
