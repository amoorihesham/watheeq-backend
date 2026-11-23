import { describe, expect, it } from 'vitest';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { allowedActionsFor, seesDeadlines } from './policies.ts';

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
