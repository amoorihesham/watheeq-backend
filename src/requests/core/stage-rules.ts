import type { ServiceTypeDefinition } from './service-types.ts';

const NEW_STAGE = 'new';
const APPROVAL_STAGE = 'approval';
const CLOSED_STAGE = 'closed';

export type MoveCheck =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'not_a_stage'
        | 'same_stage'
        | 'out_of_approval'
        | 'out_of_closed'
        | 'into_closed'
        | 'into_new'
        | 'skips_required';
    };

/**
 * A move may go back to any earlier stage except New, or forward skipping only optional stages.
 * It never leaves Approval or Closed and never enters Closed.
 */
export function checkMove(def: ServiceTypeDefinition, fromKey: string, toKey: string): MoveCheck {
  const from = def.stages.findIndex((stage) => stage.key === fromKey);
  const to = def.stages.findIndex((stage) => stage.key === toKey);

  if (from === -1) throw new Error(`Stage ${fromKey} is not in ${def.key} v${def.version}`);
  if (to === -1) return { ok: false, reason: 'not_a_stage' };
  if (fromKey === CLOSED_STAGE) return { ok: false, reason: 'out_of_closed' };
  if (to === from) return { ok: false, reason: 'same_stage' };
  if (fromKey === APPROVAL_STAGE) return { ok: false, reason: 'out_of_approval' };
  if (toKey === CLOSED_STAGE) return { ok: false, reason: 'into_closed' };
  if (toKey === NEW_STAGE) return { ok: false, reason: 'into_new' };
  if (to < from) return { ok: true };

  const skipped = def.stages.slice(from + 1, to);
  if (skipped.every((stage) => stage.optional)) return { ok: true };
  return { ok: false, reason: 'skips_required' };
}

/** A send-back returns to the stage just before Approval; null when the type has no Approval. */
export function sendBackTarget(def: ServiceTypeDefinition): string | null {
  const approval = def.stages.findIndex((stage) => stage.key === APPROVAL_STAGE);
  if (approval < 1) return null;
  return def.stages[approval - 1]?.key ?? null;
}

/** `completed` closes from here only for a type with no Approval, from the stage just before Closed. */
export function canCloseCompleted(def: ServiceTypeDefinition, currentKey: string): boolean {
  if (def.stages.some((stage) => stage.key === APPROVAL_STAGE)) return false;
  const closed = def.stages.findIndex((stage) => stage.key === CLOSED_STAGE);
  if (closed < 1) return false;
  return def.stages[closed - 1]?.key === currentKey;
}
