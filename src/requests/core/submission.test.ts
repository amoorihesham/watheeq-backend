import { describe, expect, it } from 'vitest';
import { permissionsOf, ROLES, type Role } from '../../core/permissions.ts';
import { SERVICE_TYPES, type ServiceTypeKey } from './service-types.ts';
import { canSubmit, type SubmissionFields, submissionErrors } from './submission.ts';

const definitionOf = (key: ServiceTypeKey) => {
  const definition = SERVICE_TYPES.find((type) => type.key === key);
  if (!definition) throw new Error(key);
  return definition;
};

const valid: SubmissionFields = {
  priority: 'normal',
  urgentReason: null,
  subject: 'NDA with Gulf Logistics',
  description: 'Please review.',
  attachmentIds: [],
};

describe('canSubmit', () => {
  // Which roles may submit each type for themselves; investigation is logged only by the GC.
  const expected: Record<Role, { others: boolean; investigation: boolean }> = {
    requester: { others: true, investigation: false },
    handler: { others: true, investigation: false },
    section_manager: { others: true, investigation: false },
    gc: { others: true, investigation: true },
    it_admin: { others: false, investigation: false },
    tenant_admin: { others: false, investigation: false },
    outgoing_gc: { others: false, investigation: false },
  };

  it.each(ROLES)('%s', (role) => {
    const permissions = permissionsOf([role]);
    for (const { key } of SERVICE_TYPES) {
      const want = key === 'investigation' ? expected[role].investigation : expected[role].others;
      expect(canSubmit(permissions, key), key).toBe(want);
    }
  });
});

describe('submissionErrors', () => {
  it('accepts a complete normal request', () => {
    expect(submissionErrors(definitionOf('legal_opinion'), valid)).toEqual([]);
  });

  it('accepts an urgent request with a reason', () => {
    const fields = { ...valid, priority: 'urgent' as const, urgentReason: 'Signs Thursday.' };
    expect(submissionErrors(definitionOf('legal_opinion'), fields)).toEqual([]);
  });

  it.each([null, '', '   '])('refuses urgent with the reason %j (FR-2.7)', (urgentReason) => {
    const fields = { ...valid, priority: 'urgent' as const, urgentReason };
    expect(submissionErrors(definitionOf('legal_opinion'), fields)).toEqual([
      { field: 'urgentReason', code: 'required_when_urgent' },
    ]);
  });

  it('refuses a reason on a normal request instead of dropping it', () => {
    const fields = { ...valid, urgentReason: 'Just in case.' };
    expect(submissionErrors(definitionOf('legal_opinion'), fields)).toEqual([
      { field: 'urgentReason', code: 'invalid_value' },
    ]);
  });

  it('refuses a contract_review without an attachment, and only that type (FR-2.6)', () => {
    for (const { key } of SERVICE_TYPES) {
      const errors = submissionErrors(definitionOf(key), valid);
      expect(errors, key).toEqual(
        key === 'contract_review' ? [{ field: 'attachmentIds', code: 'attachment_required' }] : [],
      );
    }
  });

  it('refuses a subject and description of only spaces, all errors together', () => {
    const fields = { ...valid, priority: 'urgent' as const, subject: ' ', description: '\n\t' };
    expect(submissionErrors(definitionOf('contract_review'), fields)).toEqual([
      { field: 'subject', code: 'required' },
      { field: 'description', code: 'required' },
      { field: 'urgentReason', code: 'required_when_urgent' },
      { field: 'attachmentIds', code: 'attachment_required' },
    ]);
  });
});
