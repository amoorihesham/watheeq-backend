import { describe, expect, it } from 'vitest';
import { permissionsOf, ROLES, type Role } from '../../core/permissions.ts';
import {
  allowedActionsFor,
  allowedCloseOutcomesFor,
  allowedMoveTargetsFor,
  approverOf,
  canAccept,
  canAnswer,
  canApprove,
  canAskQuestion,
  canClose,
  canDelete,
  canEdit,
  canEndCourtWait,
  canMove,
  canPostInternalNote,
  canPostMessage,
  canReadHistory,
  canReadInternalNotes,
  canReassign,
  canReject,
  canSendBack,
  canStartCourtWait,
  canWithdraw,
  hasApprovalRight,
  isSelfApproval,
  type PolicyRequest,
  type RequestFacts,
  seesDeadlines,
} from './policies.ts';
import type { RequestState } from './request-state.ts';
import { currentDefinition, SERVICE_TYPES } from './service-types.ts';
import { canCloseCompleted, checkMove } from './stage-rules.ts';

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

describe('canDelete', () => {
  const closed = (state: RequestState) => ({
    requesterId: 'someone',
    sectionManagerId: null,
    handlerId: null,
    state,
    stageKey: 'closed',
  });
  const actorWith = (roles: Role[]) => ({
    tenantId: 't',
    userId: 'u',
    roles,
    permissions: permissionsOf(roles),
  });

  it.each([
    ['closed', true],
    ['rejected', true],
    ['open', false],
    ['waiting_triage', false],
  ] as const)('offers the GC delete on a %s request: %s', (state, expected) => {
    expect(canDelete(actorWith(['gc']), closed(state))).toBe(expected);
  });

  it.each(['handler', 'requester', 'section_manager', 'outgoing_gc', 'tenant_admin'] as const)(
    'never offers delete to a %s',
    (role) => {
      expect(canDelete(actorWith([role]), closed('closed'))).toBe(false);
    },
  );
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
    sectionManagerId: null,
    handlerId: null,
    state,
    stageKey: 'new',
    serviceType: 'legal_opinion',
    openPause: null,
  });

  // Only actions with a live endpoint are offered; each later triage task adds its own here.
  it('offers the GC accept, reject, and edit while the request waits for triage', () => {
    expect(allowedActionsFor(actorWith(['gc']), request('waiting_triage'))).toEqual([
      'accept',
      'reject',
      'edit',
      'change_requester',
      'post_message',
      'post_internal_note',
    ]);
  });

  it('offers the GC only reassign and the thread once the request left triage', () => {
    expect(allowedActionsFor(actorWith(['gc']), request('open'))).toEqual([
      'reassign',
      'change_requester',
      'post_message',
      'post_internal_note',
    ]);
  });

  it('offers the GC approve and send_back only on an open request in Approval, and a section manager never', () => {
    const inApproval = (stageKey: string): PolicyRequest => ({
      requesterId: 'someone',
      sectionManagerId: null,
      handlerId: 'someone-else',
      state: 'open',
      stageKey,
      serviceType: 'legal_opinion',
      openPause: null,
    });
    expect(allowedActionsFor(actorWith(['gc']), inApproval('approval'))).toEqual([
      'reassign',
      'approve',
      'send_back',
      'change_requester',
      'post_message',
      'post_internal_note',
    ]);
    for (const action of ['approve', 'send_back'] as const) {
      expect(allowedActionsFor(actorWith(['gc']), inApproval('negotiation'))).not.toContain(action);
      expect(
        allowedActionsFor(actorWith(['section_manager']), inApproval('approval')),
      ).not.toContain(action);
    }
  });

  it('offers the assigned handler move, close, and a question at a working stage, and no move in Approval', () => {
    const assigned = (stageKey: string): PolicyRequest => ({
      requesterId: 'someone',
      sectionManagerId: null,
      handlerId: 'u',
      state: 'open',
      stageKey,
      serviceType: 'legal_opinion',
      openPause: null,
    });
    expect(allowedActionsFor(actorWith(['handler']), assigned('in_review'))).toEqual([
      'move',
      'close',
      'ask_question',
      'post_message',
      'post_internal_note',
    ]);
    expect(allowedActionsFor(actorWith(['handler']), assigned('approval'))).toEqual([
      'close',
      'ask_question',
      'post_message',
      'post_internal_note',
    ]);
  });

  it('offers the requester withdraw and a thread message, never a note, on their own request in triage or open', () => {
    const mine = (state: RequestState) => request(state, 'u');
    expect(allowedActionsFor(actorWith(['requester']), mine('waiting_triage'))).toEqual([
      'withdraw',
      'post_message',
    ]);
    expect(allowedActionsFor(actorWith(['requester']), mine('open'))).toEqual([
      'withdraw',
      'post_message',
    ]);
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
    const request: RequestFacts = {
      requesterId: relation === 'requester' ? 'me' : 'someone',
      sectionManagerId: null,
      handlerId: relation === 'handler' ? 'me' : null,
      state,
      stageKey: 'new',
    };

    expect(canAccept(actor, request)).toBe(expected);
    expect(canReject(actor, request)).toBe(expected);
    expect(canEdit(actor, request)).toBe(expected);
  });
});

describe('reassign policy: canReassign', () => {
  const STATES: RequestState[] = ['waiting_triage', 'open', 'closed', 'rejected'];
  // Listed by hand: the GC, on an open request, and nobody else.
  const ALLOWED: Array<[Role, RequestState]> = [['gc', 'open']];

  const cases = ROLES.flatMap((role) =>
    STATES.flatMap((state) =>
      (['requester', 'handler', 'stranger'] as const).map((relation) => ({
        role,
        state,
        relation,
        expected: ALLOWED.some(([r, s]) => r === role && s === state),
      })),
    ),
  );

  it.each(cases)('$role as $relation, $state: $expected', ({ role, state, relation, expected }) => {
    const roles: Role[] = [role];
    const actor = { tenantId: 't', userId: 'me', roles, permissions: permissionsOf(roles) };
    const request: RequestFacts = {
      requesterId: relation === 'requester' ? 'me' : 'someone',
      sectionManagerId: null,
      handlerId: relation === 'handler' ? 'me' : 'other',
      state,
      stageKey: 'assigned',
    };

    expect(canReassign(actor, request)).toBe(expected);
  });

  it('is offered in allowedActions to the GC on an open request, whoever handles it, and to nobody else', () => {
    const open = (handlerId: string): PolicyRequest => ({
      requesterId: 'someone',
      sectionManagerId: null,
      handlerId,
      state: 'open',
      stageKey: 'assigned',
      serviceType: 'contract_review',
      openPause: null,
    });
    const actorOf = (roles: Role[]) => ({
      tenantId: 't',
      userId: 'me',
      roles,
      permissions: permissionsOf(roles),
    });
    expect(allowedActionsFor(actorOf(['gc']), open('other'))).toContain('reassign');
    expect(allowedActionsFor(actorOf(['gc']), open('me'))).toContain('reassign');
    for (const roles of [['handler'], ['requester'], ['section_manager']] as Role[][])
      expect(allowedActionsFor(actorOf(roles), open('other'))).not.toContain('reassign');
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
  const SUBMITS: Record<Role, boolean> = {
    requester: true,
    handler: true,
    section_manager: true,
    gc: true,
    it_admin: false,
    tenant_admin: false,
    outgoing_gc: false,
  };
  const TRIAGES: Record<Role, boolean> = {
    requester: false,
    handler: false,
    section_manager: false,
    gc: true,
    it_admin: false,
    tenant_admin: false,
    outgoing_gc: false,
  };
  const READS_ALL: Record<Role, boolean> = {
    requester: false,
    handler: false,
    section_manager: false,
    gc: true,
    it_admin: false,
    tenant_admin: false,
    outgoing_gc: true,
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
      const request: RequestFacts = {
        requesterId: relation === 'requester' ? 'me' : 'someone',
        sectionManagerId: null,
        handlerId: relation === 'handler' ? 'me' : null,
        state,
        stageKey,
      };
      const open = state === 'open';
      const accepts = state === 'waiting_triage' || open;
      const works = WORKS[role] && relation === 'handler' && open;
      const isHandler = WORKS[role] && relation === 'handler';
      const notRequester = relation !== 'requester';
      const approves = APPROVES_ANY[role] && open && stageKey === 'approval';

      expect(canMove(actor, request)).toBe(works && stageKey !== 'approval');
      expect(canClose(actor, request)).toBe(works);
      expect(canWithdraw(actor, request)).toBe(
        WITHDRAWS_OWN[role] && relation === 'requester' && accepts,
      );
      expect(canApprove(actor, request)).toBe(approves);
      expect(canSendBack(actor, request)).toBe(approves);
      // Writing follows the relationship: the requester, the assigned handler, or the GC.
      // The outgoing GC and a legal user who is only a bystander write nothing.
      expect(canPostMessage(actor, request)).toBe(
        accepts && ((SUBMITS[role] && relation === 'requester') || isHandler || TRIAGES[role]),
      );
      expect(canPostInternalNote(actor, request)).toBe(
        accepts && notRequester && (isHandler || TRIAGES[role]),
      );
      expect(canReadInternalNotes(actor, request)).toBe(
        notRequester && (isHandler || TRIAGES[role] || READS_ALL[role]),
      );
      expect(canReadHistory(actor, request)).toBe(notRequester && LEGAL[role]);
    },
  );

  // Q2 (a), written by hand: a section manager on a request stamped with their section reads the
  // internal record and posts internal notes, and does nothing else. `permissions` guard: a
  // handler holds no `oversight.section`, so the same facts grant them nothing.
  describe('section manager rights', () => {
    const ME = 'me';
    const facts = (over: Partial<RequestFacts>): RequestFacts => ({
      requesterId: 'someone',
      sectionManagerId: ME,
      handlerId: 'sara',
      state: 'open',
      stageKey: 'assigned',
      ...over,
    });
    const asRole = (role: Role) => ({
      tenantId: 't',
      userId: ME,
      roles: [role],
      permissions: permissionsOf([role]),
    });
    const full = (r: RequestFacts): PolicyRequest => ({
      ...r,
      serviceType: 'contract_review',
      openPause: null,
    });

    it('on a request stamped with their section: reads notes and history, posts a note, nothing else', () => {
      const actor = asRole('section_manager');
      const r = facts({});
      expect(canReadInternalNotes(actor, r)).toBe(true);
      expect(canReadHistory(actor, r)).toBe(true);
      expect(canPostInternalNote(actor, r)).toBe(true);
      expect(canPostMessage(actor, r)).toBe(false);
      expect(canMove(actor, r)).toBe(false);
      expect(canClose(actor, r)).toBe(false);
      expect(canAskQuestion(actor, full(r))).toBe(false);
      expect(canStartCourtWait(actor, { ...full(r), serviceType: 'litigation_case' })).toBe(false);
      expect(canEndCourtWait(actor, { ...full(r), openPause: { kind: 'court' } })).toBe(false);
      expect(canWithdraw(actor, r)).toBe(false);
      expect(allowedActionsFor(actor, full(r))).toEqual(['post_internal_note']);
    });

    it('posts an internal note while the request waits for triage or is open, not after it ends', () => {
      const actor = asRole('section_manager');
      expect(canPostInternalNote(actor, facts({ state: 'waiting_triage' }))).toBe(true);
      expect(canPostInternalNote(actor, facts({ state: 'closed' }))).toBe(false);
      expect(canPostInternalNote(actor, facts({ state: 'rejected' }))).toBe(false);
      expect(canReadInternalNotes(actor, facts({ state: 'closed' }))).toBe(true);
    });

    it('on a request they filed: reads it as its requester, no notes, no history, no note', () => {
      const actor = asRole('section_manager');
      const r = facts({ requesterId: ME });
      expect(canReadInternalNotes(actor, r)).toBe(false);
      expect(canReadHistory(actor, r)).toBe(false);
      expect(canPostInternalNote(actor, r)).toBe(false);
      expect(canPostMessage(actor, r)).toBe(true);
      expect(allowedActionsFor(actor, full(r))).toEqual(['withdraw', 'post_message']);
    });

    it('on another section request: no notes, no note; history only as any legal user', () => {
      const actor = asRole('section_manager');
      for (const sectionManagerId of ['someone-else', null]) {
        const r = facts({ sectionManagerId });
        expect(canReadInternalNotes(actor, r)).toBe(false);
        expect(canPostInternalNote(actor, r)).toBe(false);
        expect(allowedActionsFor(actor, full(r))).toEqual([]);
      }
    });

    it('is a relationship plus the permission: a handler named as section manager gets nothing', () => {
      const actor = asRole('handler');
      const r = facts({});
      expect(canReadInternalNotes(actor, r)).toBe(false);
      expect(canPostInternalNote(actor, r)).toBe(false);
    });

    it('as the handler of their own section request: the handler rights, unchanged', () => {
      const actor = asRole('section_manager');
      const r = facts({ handlerId: ME });
      expect(allowedActionsFor(actor, full(r))).toEqual([
        'move',
        'close',
        'ask_question',
        'post_message',
        'post_internal_note',
      ]);
    });
  });

  it('gives a handler who is the requester of a request assigned to someone else no note and no history', () => {
    const roles: Role[] = ['handler'];
    const actor = { tenantId: 't', userId: 'me', roles, permissions: permissionsOf(roles) };
    const mine: RequestFacts = {
      requesterId: 'me',
      sectionManagerId: null,
      handlerId: 'someone',
      state: 'open',
      stageKey: 'assigned',
    };
    expect(canPostInternalNote(actor, mine)).toBe(false);
    expect(canReadInternalNotes(actor, mine)).toBe(false);
    expect(canReadHistory(actor, mine)).toBe(false);
    // Their own request is still theirs to talk about and to withdraw.
    expect(canPostMessage(actor, mine)).toBe(true);
    expect(canWithdraw(actor, mine)).toBe(true);
  });

  it.each<Role>(['outgoing_gc', 'it_admin'])(
    'refuses a %s who filed the request any message and any answer',
    (role) => {
      const roles: Role[] = [role];
      const actor = { tenantId: 't', userId: 'me', roles, permissions: permissionsOf(roles) };
      const own: PolicyRequest = {
        requesterId: 'me',
        sectionManagerId: null,
        handlerId: 'y',
        state: 'open',
        stageKey: 'assigned',
        serviceType: 'litigation_case',
        openPause: { kind: 'requester' },
      };
      expect(canPostMessage(actor, own)).toBe(false);
      expect(canAnswer(actor, own)).toBe(false);
      expect(allowedActionsFor(actor, own)).toEqual([]);
    },
  );

  it('lets the outgoing GC read notes and history but write nothing', () => {
    const roles: Role[] = ['outgoing_gc'];
    const actor = { tenantId: 't', userId: 'me', roles, permissions: permissionsOf(roles) };
    const closed: RequestFacts = {
      requesterId: 'x',
      sectionManagerId: null,
      handlerId: 'y',
      state: 'closed',
      stageKey: 'closed',
    };
    expect(canReadInternalNotes(actor, closed)).toBe(true);
    expect(canReadHistory(actor, closed)).toBe(true);
    const open = { ...closed, state: 'open' as const, stageKey: 'assigned' };
    expect(canPostMessage(actor, open)).toBe(false);
    expect(canPostInternalNote(actor, open)).toBe(false);
  });

  it('lets the GC approve a request they handle themselves', () => {
    const actor = {
      tenantId: 't',
      userId: 'me',
      roles: ['gc' as Role],
      permissions: permissionsOf(['gc']),
    };
    const own: RequestFacts = {
      requesterId: 'x',
      sectionManagerId: null,
      handlerId: 'me',
      state: 'open',
      stageKey: 'approval',
    };
    expect(canApprove(actor, own)).toBe(true);
  });

  it('lets the GC approve a request they filed themselves, handled by someone else', () => {
    const actor = {
      tenantId: 't',
      userId: 'me',
      roles: ['gc' as Role],
      permissions: permissionsOf(['gc']),
    };
    const own: RequestFacts = {
      requesterId: 'me',
      sectionManagerId: null,
      handlerId: 'x',
      state: 'open',
      stageKey: 'approval',
    };
    expect(canApprove(actor, own)).toBe(true);
    expect(canSendBack(actor, own)).toBe(true);
  });

  it('lets a section manager move their own request outside Approval but not approve it', () => {
    const roles: Role[] = ['section_manager'];
    const actor = { tenantId: 't', userId: 'me', roles, permissions: permissionsOf(roles) };
    const own: RequestFacts = {
      requesterId: 'x',
      sectionManagerId: null,
      handlerId: 'me',
      state: 'open',
      stageKey: 'approval',
    };
    expect(canMove(actor, own)).toBe(false);
    expect(canMove(actor, { ...own, stageKey: 'in_review' })).toBe(true);
    expect(canApprove(actor, own)).toBe(false);
  });
});

describe('section manager approval (FR-5.9 to FR-5.11)', () => {
  const manager = (roles: Role[] = ['section_manager']) => ({
    tenantId: 't',
    userId: 'me',
    roles,
    permissions: permissionsOf(roles),
  });
  const facts = (over: Partial<RequestFacts>): RequestFacts => ({
    requesterId: 'sara',
    handlerId: 'omar',
    sectionManagerId: 'me',
    state: 'open',
    stageKey: 'approval',
    ...over,
  });

  it('lets the manager of the request section approve and send back, and offers both', () => {
    const request = facts({});
    expect(hasApprovalRight(manager(), request)).toBe(true);
    expect(isSelfApproval(manager(), request)).toBe(false);
    expect(canApprove(manager(), request)).toBe(true);
    expect(canSendBack(manager(), request)).toBe(true);
    expect(
      allowedActionsFor(manager(), {
        ...request,
        serviceType: 'contract_review',
        openPause: null,
      }),
    ).toEqual(expect.arrayContaining(['approve', 'send_back']));
  });

  it.each([
    ['another section (the manager is someone else)', { sectionManagerId: 'lina' }],
    ['no stamp or a managerless section', { sectionManagerId: null }],
  ])('gives the manager no right on %s', (_name, over) => {
    const request = facts(over);
    expect(hasApprovalRight(manager(), request)).toBe(false);
    expect(canApprove(manager(), request)).toBe(false);
    expect(canSendBack(manager(), request)).toBe(false);
  });

  it('gives no right outside Approval', () => {
    expect(canApprove(manager(), facts({ stageKey: 'negotiation' }))).toBe(false);
    expect(canApprove(manager(), facts({ state: 'closed' }))).toBe(false);
  });

  it.each([
    ['handles it', { handlerId: 'me' }],
    ['filed it', { requesterId: 'me' }],
  ])(
    'has the right but is a self approval when the manager %s, and never offers it',
    (_n, over) => {
      const request = facts(over);
      expect(hasApprovalRight(manager(), request)).toBe(true);
      expect(isSelfApproval(manager(), request)).toBe(true);
      expect(canApprove(manager(), request)).toBe(false);
      expect(canSendBack(manager(), request)).toBe(false);
      expect(
        allowedActionsFor(manager(), {
          ...request,
          serviceType: 'contract_review',
          openPause: null,
        }),
      ).not.toEqual(expect.arrayContaining(['approve']));
    },
  );

  it('keeps the GC approving any request, their own included, never a self approval', () => {
    const gc = manager(['gc']);
    for (const over of [
      { sectionManagerId: null },
      { sectionManagerId: 'lina' },
      { handlerId: 'me' },
      { requesterId: 'me' },
    ]) {
      const request = facts(over);
      expect(isSelfApproval(gc, request)).toBe(false);
      expect(canApprove(gc, request)).toBe(true);
    }
  });

  it('gives a handler the manager id of a section they do not hold the permission for nothing', () => {
    expect(hasApprovalRight(manager(['handler']), facts({}))).toBe(false);
  });
});

describe('pause policies: ask, answer, court wait, court resume', () => {
  type Relation = 'requester' | 'handler' | 'stranger';
  type Combo = {
    role: Role;
    relation: Relation;
    state: RequestState;
    serviceType: string;
    pause: 'none' | 'requester' | 'court';
  };
  const STATES: RequestState[] = ['waiting_triage', 'open', 'closed', 'rejected'];
  const RELATIONS: Relation[] = ['requester', 'handler', 'stranger'];
  const SERVICE_TYPES = ['litigation_case', 'legal_opinion'];
  const PAUSES = ['none', 'requester', 'court'] as const;

  // The whole policy, written out by hand: every combination NOT listed here must be refused.
  // Only holders of request.work (handler, section manager, GC) act as the assigned handler;
  // only holders of request.submit (those three and the requester) answer as the requester.
  const ALLOWED: Record<'ask_question' | 'answer' | 'court_wait' | 'court_resume', Combo[]> = {
    ask_question: [
      {
        role: 'handler',
        relation: 'handler',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'none',
      },
      {
        role: 'handler',
        relation: 'handler',
        state: 'open',
        serviceType: 'legal_opinion',
        pause: 'none',
      },
      {
        role: 'section_manager',
        relation: 'handler',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'none',
      },
      {
        role: 'section_manager',
        relation: 'handler',
        state: 'open',
        serviceType: 'legal_opinion',
        pause: 'none',
      },
      {
        role: 'gc',
        relation: 'handler',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'none',
      },
      {
        role: 'gc',
        relation: 'handler',
        state: 'open',
        serviceType: 'legal_opinion',
        pause: 'none',
      },
    ],
    answer: [
      {
        role: 'requester',
        relation: 'requester',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'requester',
      },
      {
        role: 'requester',
        relation: 'requester',
        state: 'open',
        serviceType: 'legal_opinion',
        pause: 'requester',
      },
      {
        role: 'handler',
        relation: 'requester',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'requester',
      },
      {
        role: 'handler',
        relation: 'requester',
        state: 'open',
        serviceType: 'legal_opinion',
        pause: 'requester',
      },
      {
        role: 'section_manager',
        relation: 'requester',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'requester',
      },
      {
        role: 'section_manager',
        relation: 'requester',
        state: 'open',
        serviceType: 'legal_opinion',
        pause: 'requester',
      },
      {
        role: 'gc',
        relation: 'requester',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'requester',
      },
      {
        role: 'gc',
        relation: 'requester',
        state: 'open',
        serviceType: 'legal_opinion',
        pause: 'requester',
      },
    ],
    court_wait: [
      {
        role: 'handler',
        relation: 'handler',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'none',
      },
      {
        role: 'handler',
        relation: 'handler',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'court',
      },
      {
        role: 'section_manager',
        relation: 'handler',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'none',
      },
      {
        role: 'section_manager',
        relation: 'handler',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'court',
      },
      {
        role: 'gc',
        relation: 'handler',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'none',
      },
      {
        role: 'gc',
        relation: 'handler',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'court',
      },
    ],
    court_resume: [
      {
        role: 'handler',
        relation: 'handler',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'court',
      },
      {
        role: 'handler',
        relation: 'handler',
        state: 'open',
        serviceType: 'legal_opinion',
        pause: 'court',
      },
      {
        role: 'section_manager',
        relation: 'handler',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'court',
      },
      {
        role: 'section_manager',
        relation: 'handler',
        state: 'open',
        serviceType: 'legal_opinion',
        pause: 'court',
      },
      {
        role: 'gc',
        relation: 'handler',
        state: 'open',
        serviceType: 'litigation_case',
        pause: 'court',
      },
      {
        role: 'gc',
        relation: 'handler',
        state: 'open',
        serviceType: 'legal_opinion',
        pause: 'court',
      },
    ],
  };

  const POLICIES = {
    ask_question: canAskQuestion,
    answer: canAnswer,
    court_wait: canStartCourtWait,
    court_resume: canEndCourtWait,
  };

  function listed(action: keyof typeof ALLOWED, combo: Combo): boolean {
    return ALLOWED[action].some(
      (c) =>
        c.role === combo.role &&
        c.relation === combo.relation &&
        c.state === combo.state &&
        c.serviceType === combo.serviceType &&
        c.pause === combo.pause,
    );
  }

  const cases: Combo[] = ROLES.flatMap((role) =>
    STATES.flatMap((state) =>
      RELATIONS.flatMap((relation) =>
        SERVICE_TYPES.flatMap((serviceType) =>
          PAUSES.map((pause) => ({ role, state, relation, serviceType, pause })),
        ),
      ),
    ),
  );

  it.each(cases)('$role as $relation, $state, $serviceType, pause $pause', (combo) => {
    const roles: Role[] = [combo.role];
    const actor = { tenantId: 't', userId: 'me', roles, permissions: permissionsOf(roles) };
    const request: PolicyRequest = {
      requesterId: combo.relation === 'requester' ? 'me' : 'someone',
      sectionManagerId: null,
      handlerId: combo.relation === 'handler' ? 'me' : null,
      state: combo.state,
      stageKey: 'assigned',
      serviceType: combo.serviceType,
      openPause: combo.pause === 'none' ? null : { kind: combo.pause },
    };
    for (const action of Object.keys(POLICIES) as (keyof typeof POLICIES)[]) {
      expect(POLICIES[action](actor, request), action).toBe(listed(action, combo));
    }
  });

  it('keeps the hand-written list free of duplicates', () => {
    for (const rows of Object.values(ALLOWED)) {
      const keys = rows.map((c) => JSON.stringify(c));
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it('lets a handler who filed the request answer its question but never ask on it', () => {
    const roles: Role[] = ['handler'];
    const actor = { tenantId: 't', userId: 'me', roles, permissions: permissionsOf(roles) };
    const own: PolicyRequest = {
      requesterId: 'me',
      sectionManagerId: null,
      handlerId: 'x',
      state: 'open',
      stageKey: 'assigned',
      serviceType: 'litigation_case',
      openPause: { kind: 'requester' },
    };
    expect(canAnswer(actor, own)).toBe(true);
    expect(canAskQuestion(actor, { ...own, openPause: null })).toBe(false);
  });
});

describe('allowedMoveTargetsFor and allowedCloseOutcomesFor', () => {
  const actorWith = (roles: Role[], userId = 'u') => ({
    tenantId: 't',
    userId,
    roles,
    permissions: permissionsOf(roles),
  });
  const handler = actorWith(['handler']);
  const STATES: RequestState[] = ['waiting_triage', 'open', 'closed', 'rejected'];
  const facts = (stageKey: string, state: RequestState = 'open', requesterId = 'someone') => ({
    requesterId,
    sectionManagerId: null,
    handlerId: 'u',
    state,
    stageKey,
  });

  // The promise the frontend builds on: a listed target or outcome is exactly one the command
  // accepts. Asked of every type, stage, state, and role, against the command's own two checks.
  it('lists a target exactly when canMove and checkMove both accept it, for every type, stage, state, and role', () => {
    for (const def of SERVICE_TYPES) {
      for (const from of def.stages) {
        for (const state of STATES) {
          for (const role of ROLES) {
            const actor = actorWith([role]);
            const request = facts(from.key, state);
            const expected = def.stages
              .map((stage) => stage.key)
              .filter((to) => canMove(actor, request) && checkMove(def, from.key, to).ok);
            expect(
              allowedMoveTargetsFor(actor, request, def),
              `${def.key} ${from.key} ${state} ${role}`,
            ).toEqual(expected);
          }
        }
      }
    }
  });

  it('lists an outcome exactly when canClose, and for completed canCloseCompleted, accept it, for every type, stage, state, and role', () => {
    for (const def of SERVICE_TYPES) {
      for (const stage of def.stages) {
        for (const state of STATES) {
          for (const role of ROLES) {
            const actor = actorWith([role]);
            const request = facts(stage.key, state);
            const expected = (['completed', 'withdrawn'] as const).filter(
              (outcome) =>
                canClose(actor, request) &&
                (outcome === 'withdrawn' || canCloseCompleted(def, stage.key)),
            );
            expect(
              allowedCloseOutcomesFor(actor, request, def),
              `${def.key} ${stage.key} ${state} ${role}`,
            ).toEqual(expected);
          }
        }
      }
    }
  });

  // The four examples of the frontend's contract request (#17), as the frontend will read them.
  const litigation = currentDefinition('litigation_case');

  it('offers the handler of a litigation case at Judgment every earlier stage but New, and Enforcement past the optional Appeal', () => {
    expect(allowedMoveTargetsFor(handler, facts('judgment'), litigation)).toEqual([
      'assigned',
      'case_preparation',
      'filed',
      'hearings',
      'appeal',
      'enforcement',
    ]);
    expect(allowedCloseOutcomesFor(handler, facts('judgment'), litigation)).toEqual(['withdrawn']);
  });

  it('offers the handler of a litigation case at Enforcement completed, and no forward move', () => {
    expect(allowedMoveTargetsFor(handler, facts('enforcement'), litigation)).toEqual([
      'assigned',
      'case_preparation',
      'filed',
      'hearings',
      'judgment',
      'appeal',
    ]);
    expect(allowedCloseOutcomesFor(handler, facts('enforcement'), litigation)).toEqual([
      'completed',
      'withdrawn',
    ]);
  });

  it('offers the handler of a contract review in Approval no move and only withdrawn', () => {
    const def = currentDefinition('contract_review');
    expect(allowedMoveTargetsFor(handler, facts('approval'), def)).toEqual([]);
    expect(allowedCloseOutcomesFor(handler, facts('approval'), def)).toEqual(['withdrawn']);
  });

  it('offers the requester of a request nothing, even a handler who filed one assigned to someone else', () => {
    const requester = actorWith(['requester'], 'me');
    const lawyerWhoFiled = actorWith(['handler'], 'me');
    const theirs = { ...facts('enforcement', 'open', 'me'), handlerId: 'someone' };
    for (const actor of [requester, lawyerWhoFiled]) {
      expect(allowedMoveTargetsFor(actor, theirs, litigation)).toEqual([]);
      expect(allowedCloseOutcomesFor(actor, theirs, litigation)).toEqual([]);
    }
  });
});

describe('approverOf', () => {
  const GC = 'gc-1';
  const MANAGER = 'mona';
  it.each<[string, string | null, string | null, string, string | null, string | null]>([
    ['the stamped section manager', MANAGER, 'omar', 'sara', GC, MANAGER],
    ['the GC for a null stamp or a managerless section', null, 'omar', 'sara', GC, GC],
    ['the GC when the manager handles it', MANAGER, MANAGER, 'sara', GC, GC],
    ['the GC when the manager filed it', MANAGER, 'omar', MANAGER, GC, GC],
    ['nobody when there is no manager and no GC', null, 'omar', 'sara', null, null],
  ])('%s', (_name, sectionManagerId, handlerId, requesterId, gcId, expected) => {
    expect(approverOf({ sectionManagerId, handlerId, requesterId }, gcId)).toBe(expected);
  });
});
