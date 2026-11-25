import { describe, expect, it } from 'vitest';
import { currentDefinition, SERVICE_TYPES, type ServiceTypeKey } from './service-types.ts';
import { canCloseCompleted, checkMove, sendBackTarget } from './stage-rules.ts';

/** Every allowed move, written out by hand: from stage -> the stages it may move to. */
const ALLOWED: Record<ServiceTypeKey, Record<string, string[]>> = {
  contract_review: {
    new: ['assigned'],
    assigned: ['in_review'],
    in_review: ['assigned', 'negotiation'],
    negotiation: ['assigned', 'in_review', 'approval'],
    approval: [],
    closed: ['assigned', 'in_review', 'negotiation', 'approval'],
  },
  draft_contract: {
    new: ['assigned'],
    assigned: ['drafting'],
    drafting: ['assigned', 'requester_review'],
    requester_review: ['assigned', 'drafting', 'approval'],
    approval: [],
    closed: ['assigned', 'drafting', 'requester_review', 'approval'],
  },
  legal_opinion: {
    new: ['assigned'],
    assigned: ['research'],
    research: ['assigned', 'drafting'],
    drafting: ['assigned', 'research', 'approval'],
    approval: [],
    closed: ['assigned', 'research', 'drafting', 'approval'],
  },
  investigation: {
    new: ['assigned'],
    assigned: ['fact_gathering'],
    fact_gathering: ['assigned', 'analysis'],
    analysis: ['assigned', 'fact_gathering', 'report'],
    report: ['assigned', 'fact_gathering', 'analysis', 'approval'],
    approval: [],
    closed: ['assigned', 'fact_gathering', 'analysis', 'report', 'approval'],
  },
  litigation_case: {
    new: ['assigned'],
    assigned: ['case_preparation'],
    case_preparation: ['assigned', 'filed'],
    filed: ['assigned', 'case_preparation', 'hearings'],
    hearings: ['assigned', 'case_preparation', 'filed', 'judgment'],
    judgment: ['assigned', 'case_preparation', 'filed', 'hearings', 'appeal', 'enforcement'],
    appeal: ['assigned', 'case_preparation', 'filed', 'hearings', 'judgment', 'enforcement'],
    enforcement: ['assigned', 'case_preparation', 'filed', 'hearings', 'judgment', 'appeal'],
    closed: [
      'assigned',
      'case_preparation',
      'filed',
      'hearings',
      'judgment',
      'appeal',
      'enforcement',
    ],
  },
};

describe('checkMove over every pair of stages', () => {
  it.each(SERVICE_TYPES.map((def) => [def.key, def] as const))('%s', (key, def) => {
    const table = ALLOWED[key];
    expect(Object.keys(table)).toEqual(def.stages.map((stage) => stage.key));

    for (const from of def.stages) {
      for (const to of def.stages) {
        const expected = table[from.key]?.includes(to.key) ?? false;
        const result = checkMove(def, from.key, to.key);
        expect(result.ok, `${key}: ${from.key} -> ${to.key}`).toBe(expected);
      }
    }
  });
});

describe('checkMove named cases', () => {
  const review = currentDefinition('contract_review');
  const litigation = currentDefinition('litigation_case');

  it('refuses In review to Approval because Negotiation is required', () => {
    expect(checkMove(review, 'in_review', 'approval')).toEqual({
      ok: false,
      reason: 'skips_required',
    });
  });

  it('allows Negotiation to In review', () => {
    expect(checkMove(review, 'negotiation', 'in_review')).toEqual({ ok: true });
  });

  it('allows Judgment to Enforcement, skipping the optional Appeal', () => {
    expect(checkMove(litigation, 'judgment', 'enforcement')).toEqual({ ok: true });
  });

  it('allows Judgment to Appeal', () => {
    expect(checkMove(litigation, 'judgment', 'appeal')).toEqual({ ok: true });
  });

  it('refuses any move into New', () => {
    expect(checkMove(review, 'negotiation', 'new')).toEqual({ ok: false, reason: 'into_new' });
    expect(checkMove(review, 'assigned', 'new')).toEqual({ ok: false, reason: 'into_new' });
  });

  it('refuses leaving Approval for an earlier stage', () => {
    expect(checkMove(review, 'approval', 'negotiation')).toEqual({
      ok: false,
      reason: 'out_of_approval',
    });
  });

  it('refuses Enforcement to Closed', () => {
    expect(checkMove(litigation, 'enforcement', 'closed')).toEqual({
      ok: false,
      reason: 'into_closed',
    });
  });

  it('refuses a move to the same stage', () => {
    expect(checkMove(review, 'in_review', 'in_review')).toEqual({
      ok: false,
      reason: 'same_stage',
    });
  });

  it('refuses a target that is not a stage of the type', () => {
    expect(checkMove(review, 'in_review', 'hearings')).toEqual({
      ok: false,
      reason: 'not_a_stage',
    });
  });

  it('throws for a current stage that is not in the type', () => {
    expect(() => checkMove(review, 'hearings', 'assigned')).toThrow(
      'Stage hearings is not in contract_review v1',
    );
  });
});

describe('sendBackTarget', () => {
  it.each([
    ['contract_review', 'negotiation'],
    ['draft_contract', 'requester_review'],
    ['legal_opinion', 'drafting'],
    ['investigation', 'report'],
    ['litigation_case', null],
  ] as const)('%s returns to %s', (key, target) => {
    expect(sendBackTarget(currentDefinition(key))).toBe(target);
  });
});

describe('canCloseCompleted', () => {
  const litigation = currentDefinition('litigation_case');

  it('lets a litigation case close completed from Enforcement', () => {
    expect(canCloseCompleted(litigation, 'enforcement')).toBe(true);
  });

  it('refuses a litigation case from Judgment', () => {
    expect(canCloseCompleted(litigation, 'judgment')).toBe(false);
  });

  it('refuses every other litigation stage', () => {
    for (const stage of litigation.stages) {
      expect(canCloseCompleted(litigation, stage.key)).toBe(stage.key === 'enforcement');
    }
  });

  it.each(['contract_review', 'draft_contract', 'legal_opinion', 'investigation'] as const)(
    '%s never closes completed, from any stage',
    (key) => {
      const def = currentDefinition(key);
      for (const stage of def.stages) {
        expect(canCloseCompleted(def, stage.key), `${key}: ${stage.key}`).toBe(false);
      }
    },
  );
});
