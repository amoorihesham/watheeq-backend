import { describe, expect, it } from 'vitest';
import type { AuditEvent } from './record-audit-event.ts';

const base = {
  tenantId: 't',
  action: 'tenant.created',
  targetType: 'tenant',
  targetId: 'x',
  data: {},
} as const;

describe('AuditEvent', () => {
  it('does not compile for a watheeq event with an actor, or a user event without one', () => {
    const neverRuns = () => {
      const ok: AuditEvent[] = [
        { ...base, actorId: 'u' },
        { ...base, actorId: null },
        { ...base, actorId: null, actorKind: 'watheeq' },
      ];
      // @ts-expect-error a person acting is always a user
      const withActor: AuditEvent = { ...base, actorId: 'u', actorKind: 'watheeq' };
      return [ok, withActor];
    };
    expect(neverRuns).toBeTypeOf('function');
  });
});
