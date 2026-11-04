# 0009 - The contract file validates incoming requests

Status: accepted, 2026-11-04

## Context
The backend owns `contracts/openapi.yaml`, and the frontend builds against it (ADR 0006).
If input validation is written separately in code, the contract and the real behavior drift apart without anyone noticing.

## Options
- A. Validate incoming bodies, parameters, and queries at runtime against the schemas in `openapi.yaml`.
- B. Define schemas in code and generate the contract from them.
- C. Write the contract and the validation by hand, separately.

## Decision
A.
The contract is written first and loaded at startup; every route validates its input against it.
Tests also validate responses against it.
Business rules that a schema cannot express (stage order, self-approval, reason required on refusal) live in domain code and return their own `409` or `422` codes.

## Consequences
- A field added to the contract but not to the code, or the reverse, fails a test.
- Contract edits are real code changes and go through review like any other.
- B was rejected because the contract would follow the code instead of leading it, which is the opposite of contract-first.
