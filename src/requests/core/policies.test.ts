import { describe, expect, it } from 'vitest';
import { permissionsOf, ROLES, type Role } from '../../core/permissions.ts';
import {
  allowedActionsFor,
  canAccept,
  canApprove,
  canClose,
  canEdit,
  canMove,
  canPostInternalNote,
  canPostMessage,
  canReadHistory,
  canReject,
  canSendBack,
  canWithdraw,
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
  const actorWith = (roles: Role[]) => ({
    tenantId: 't',
    userId: 'u',
    roles,
    permissions: permissionsOf(roles),
  });
  const request = (state: RequestState, requesterId = 'someone'): PolicyRequest => ({
    requesterId,
    handlerId: null,
    state,
    stageKey: 'new',
  });

  // Only actions with a live endpoint are offered; each later triage task adds its own here.
  it('offers the GC accept, reject, and edit while the request waits for triage', () => {
    expect(allowedActionsFor(actorWith(['gc']), request('waiting_triage'))).toEqual([
      'accept',
      'reject',
      'edit',
    ]);
  });

  it('offers the GC nothing once the request left triage', () => {
    expect(allowedActionsFor(actorWith(['gc']), request('open'))).toEqual([]);
  });

  it('offers the requester only withdraw on their own request in triage or open', () => {
    const mine = (state: RequestState) => request(state, 'u');
    expect(allowedActionsFor(actorWith(['requester']), mine('waiting_triage'))).toEqual([
      'withdraw',
    ]);
    expect(allowedActionsFor(actorWith(['requester']), mine('open'))).toEqual(['withdraw']);
    expect(allowedActionsFor(actorWith(['requester']), mine('closed'))).toEqual([]);
    expect(allowedActionsFor(actorWith(['requester']), request('open'))).toEqual([]);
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

describe('work policies', () => {
  const STATES: RequestState[] = ['waiting_triage', 'open', 'closed', 'rejected'];
  const STAGES = ['new', 'assigned', 'approval', 'closed'];
  const RELATIONS = ['requester', 'handler', 'stranger'] as const;

  // Written out by hand per role, not derived from the permission map, so a wrong map shows up.
  const WORKS: Record<Role, boolean> = {
    requester: false,
    handler: true,
    section_manager: true,
    gc: true,
    it_admin: false,
    tenant_admin: false,
    outgoing_gc: false,
  };
  const APPROVES_ANY: Record<Role, boolean> = {
    requester: false,
    handler: false,
    section_manager: false,
    gc: true,
    it_admin: false,
    tenant_admin: false,
    outgoing_gc: false,
  };
  const WITHDRAWS_OWN: Record<Role, boolean> = {
    requester: true,
    handler: true,
    section_manager: true,
    gc: true,
    it_admin: false,
    tenant_admin: false,
    outgoing_gc: false,
  };
  const LEGAL: Record<Role, boolean> = {
    requester: false,
    handler: true,
    section_manager: true,
    gc: true,
    it_admin: false,
    tenant_admin: false,
    outgoing_gc: true,
  };

  const cases = ROLES.flatMap((role) =>
    STATES.flatMap((state) =>
      STAGES.flatMap((stageKey) =>
        RELATIONS.map((relation) => ({ role, state, stageKey, relation })),
      ),
    ),
  );

  it.each(cases)(
    '$role as $relation, $state at $stageKey',
    ({ role, state, stageKey, relation }) => {
      const roles: Role[] = [role];
      const actor = { tenantId: 't', userId: 'me', roles, permissions: permissionsOf(roles) };
      const request: PolicyRequest = {
        requesterId: relation === 'requester' ? 'me' : 'someone',
        handlerId: relation === 'handler' ? 'me' : null,
        state,
        stageKey,
      };
      const open = state === 'open';
      const accepts = state === 'waiting_triage' || open;
      const works = WORKS[role] && relation === 'handler' && open;
      const approves = APPROVES_ANY[role] && open && stageKey === 'approval';

      expect(canMove(actor, request)).toBe(works);
      expect(canClose(actor, request)).toBe(works);
      expect(canWithdraw(actor, request)).toBe(
        WITHDRAWS_OWN[role] && relation === 'requester' && accepts,
      );
      expect(canApprove(actor, request)).toBe(approves);
      expect(canSendBack(actor, request)).toBe(approves);
      expect(canPostMessage(actor, request)).toBe(
        accepts && (relation === 'requester' || LEGAL[role]),
      );
      expect(canPostInternalNote(actor, request)).toBe(accepts && LEGAL[role]);
      expect(canReadHistory(actor, request)).toBe(LEGAL[role]);
    },
  );

  it('lets the GC approve a request they handle themselves', () => {
    const actor = {
      tenantId: 't',
      userId: 'me',
      roles: ['gc' as Role],
      permissions: permissionsOf(['gc']),
    };
    const own: PolicyRequest = {
      requesterId: 'x',
      handlerId: 'me',
      state: 'open',
      stageKey: 'approval',
    };
    expect(canApprove(actor, own)).toBe(true);
  });

  it('lets a section manager move their own request but not approve it', () => {
    const roles: Role[] = ['section_manager'];
    const actor = { tenantId: 't', userId: 'me', roles, permissions: permissionsOf(roles) };
    const own: PolicyRequest = {
      requesterId: 'x',
      handlerId: 'me',
      state: 'open',
      stageKey: 'approval',
    };
    expect(canMove(actor, own)).toBe(true);
    expect(canApprove(actor, own)).toBe(false);
  });
});
