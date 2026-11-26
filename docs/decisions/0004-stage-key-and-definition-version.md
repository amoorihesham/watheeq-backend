# 0004 - Requests point to stages by stable key and definition version

Status: accepted, 2026-11-04

## Context
Stages are fixed per service type today (FR-4.12).
Per-tenant configurable stages are a planned paid tier, and stored requests must survive a change to a type's stage list without being rewritten (NFR-13).

## Options
- A. The request stores the service type key, a definition version, and a stable stage key.
- B. The request stores the stage's position number.
- C. Stages live as database rows per tenant from day one.

## Decision
A.
A request stores `service_type` (for example `contract_review`), `definition_version` (today `1`), and `stage_key` (for example `in_review`).
Version 1 of every service type is defined in code, with its ordered stages, the optional ones, and its rules.
Stage keys are never renamed or reused within a definition version.

## Consequences
- When configurable stages arrive, tenant definitions become version 2 and above in a table, and old requests keep pointing at their own version.
- Moving between stages, skipping the optional Appeal, and moving back are rules read from the definition, not hard-coded per type.
- The API sends stage keys, and the frontend owns their Arabic and English labels.
- While stages are defined in code, `StageKey` is a closed enum in the contract, so the frontend can prove every key has both labels (issue #22).
  Tenant-defined stages are the trigger to reopen it: their keys and names are tenant data the frontend cannot know in advance, so each definition then carries its stages' names.
  Reopening is a breaking contract change, made in the same release as tenant definitions.
- B was rejected because inserting a stage would silently move every stored request; C was rejected as building the workflow engine before it is sold.
