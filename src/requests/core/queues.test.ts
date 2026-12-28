import { describe, expect, it } from 'vitest';
import { permissionsOf, ROLES, type Role } from '../../core/permissions.ts';
import { defaultQueue, mayUseQueue } from './queues.ts';

const LEGAL: readonly Role[] = ['handler', 'section_manager', 'gc', 'outgoing_gc'];

describe('mayUseQueue', () => {
  it.each(ROLES)('lets %s list their own requests', (role) => {
    expect(mayUseQueue(permissionsOf([role]), 'mine')).toBe(true);
  });

  it.each(ROLES)('opens the triage queue to %s only if they are legal', (role) => {
    expect(mayUseQueue(permissionsOf([role]), 'triage')).toBe(LEGAL.includes(role));
  });

  it.each([
    ['requester', false],
    ['handler', false],
    ['section_manager', true],
    ['gc', true],
    ['it_admin', false],
    ['tenant_admin', false],
    ['outgoing_gc', false],
  ] as const)('opens awaiting_my_approval only to roles that approve: %s %s', (role, allowed) => {
    expect(mayUseQueue(permissionsOf([role]), 'awaiting_my_approval')).toBe(allowed);
  });
});

describe('defaultQueue', () => {
  it('gives a requester their own list and a legal user everything they may see', () => {
    expect(defaultQueue(permissionsOf(['requester']))).toBe('mine');
    expect(defaultQueue(permissionsOf(['gc']))).toBeNull();
  });
});
