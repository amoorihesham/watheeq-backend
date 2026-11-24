import { describe, expect, it } from 'vitest';
import { permissionsOf, ROLES, type Role } from '../../core/permissions.ts';
import {
  allowedActionsFor,
  canAccept,
  canEdit,
  canReject,
  type PolicyRequest,
  seesDeadlines,
} from './policies.ts';
import type { RequestState } from './request-state.ts';

describe('seesDeadlines', () => {
  it.each<[Role, boolean]>([
    ['requester', false],
    ['handler', true],
    ['section_manager', true],
    ['gc', true],
    ['outgoing_gc', true],
    ['it_admin', false],
    ['tenant_admin', false],
  ])('%s: %s', (role, expected) => {
    expect(seesDeadlines(permissionsOf([role]))).toBe(expected);
  });
});

describe('allowedActionsFor', () => {
  it('offers nothing in phase 1, where no request action has an endpoint', () => {
    const roles: Role[] = ['gc'];
    const actor = { tenantId: 't', userId: 'u', roles, permissions: permissionsOf(roles) };
    const request = {
      requesterId: 'u',
      handlerId: 'u',
      state: 'waiting_triage',
      stageKey: 'new',
    } as const;

    expect(allowedActionsFor(actor, request)).toEqual([]);
  });
});

describe('triage policies: canAccept, canReject, canEdit', () => {
  const STATES: RequestState[] = ['waiting_triage', 'open', 'closed', 'rejected'];
  const TRIAGES: Record<Role, boolean> = {
    requester: false,
    handler: false,
    section_manager: false,
    gc: true,
    it_admin: false,
    tenant_admin: false,
    outgoing_gc: false,
  };

  // Every role against every state, as the requester, the handler, and a stranger to the
  // request: only the GC may triage, only in triage, and the relationship changes nothing.
  const cases = ROLES.flatMap((role) =>
    STATES.flatMap((state) =>
      (['requester', 'handler', 'stranger'] as const).map((relation) => ({
        role,
        state,
        relation,
        expected: TRIAGES[role] && state === 'waiting_triage',
      })),
    ),
  );

  it.each(cases)('$role as $relation, $state: $expected', ({ role, state, relation, expected }) => {
    const roles: Role[] = [role];
    const actor = { tenantId: 't', userId: 'me', roles, permissions: permissionsOf(roles) };
    const request: PolicyRequest = {
      requesterId: relation === 'requester' ? 'me' : 'someone',
      handlerId: relation === 'handler' ? 'me' : null,
      state,
      stageKey: 'new',
    };

    expect(canAccept(actor, request)).toBe(expected);
    expect(canReject(actor, request)).toBe(expected);
    expect(canEdit(actor, request)).toBe(expected);
  });
});
