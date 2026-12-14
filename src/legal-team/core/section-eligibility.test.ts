import { describe, expect, it } from 'vitest';
import type { Role } from '../../core/permissions.ts';
import { ineligiblePeople, type SectionCandidate } from './section-eligibility.ts';

const person = (roles: Role[], active = true): SectionCandidate => ({ active, roles });
const KNOWN = new Map<string, SectionCandidate>([
  ['mona', person(['section_manager'])],
  ['mona-also-handler', person(['section_manager', 'handler'])],
  ['sara', person(['handler'])],
  ['omar', person(['handler'])],
  ['gc', person(['gc', 'handler', 'section_manager'])],
  ['gone', person(['handler'], false)],
  ['gone-manager', person(['section_manager'], false)],
  ['asker', person(['requester'])],
  ['admin', person(['tenant_admin'])],
]);
const run = (managerId: string, handlerIds: string[]) =>
  ineligiblePeople({ managerId, handlerIds }, KNOWN);

describe('ineligiblePeople', () => {
  it.each([
    ['a manager and two handlers', 'mona', ['sara', 'omar']],
    ['no handlers', 'mona', []],
    ['a manager who also holds handler', 'mona-also-handler', ['sara']],
  ])('accepts %s', (_name, manager, handlers) => {
    expect(run(manager, handlers)).toEqual([]);
  });

  it.each([
    ['a handler as the manager', 'sara'],
    ['a requester as the manager', 'asker'],
    ['an admin as the manager', 'admin'],
    ['the GC as the manager', 'gc'],
    ['a deactivated or erased manager', 'gone-manager'],
    ['an unknown manager', 'nobody'],
  ])('refuses %s on managerId', (_name, manager) => {
    expect(run(manager, [])).toEqual([{ field: 'managerId', code: 'handler_not_eligible' }]);
  });

  it('refuses each unfit handler at its own index, and says nothing of the fit ones', () => {
    expect(run('mona', ['sara', 'asker', 'omar', 'gc', 'gone', 'mona', 'nobody'])).toEqual([
      { field: 'handlerIds.1', code: 'handler_not_eligible' },
      { field: 'handlerIds.3', code: 'handler_not_eligible' },
      { field: 'handlerIds.4', code: 'handler_not_eligible' },
      { field: 'handlerIds.5', code: 'handler_not_eligible' },
      { field: 'handlerIds.6', code: 'handler_not_eligible' },
    ]);
  });

  it('lists the manager first, then the handlers', () => {
    expect(run('asker', ['nobody'])).toEqual([
      { field: 'managerId', code: 'handler_not_eligible' },
      { field: 'handlerIds.0', code: 'handler_not_eligible' },
    ]);
  });
});
