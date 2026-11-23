import type { Permission } from '../../core/permissions.ts';
import type { FieldError } from '../../core/refusal.ts';
import { type ServiceTypeDefinition, serviceTypesFor } from './service-types.ts';

/**
 * May the caller submit a request of this type for themselves?
 * They need `request.submit`, and the type must be one they are offered: investigation only for
 * those who triage (FR-2.5, FR-3.3), the same rule that shapes `GET /service-types`.
 */
export function canSubmit(permissions: readonly Permission[], serviceType: string): boolean {
  if (!permissions.includes('request.submit')) return false;
  return serviceTypesFor(permissions).some((type) => type.key === serviceType);
}

export type SubmissionFields = {
  priority: 'normal' | 'urgent';
  urgentReason: string | null;
  subject: string;
  description: string;
  attachmentIds: readonly string[];
};

const isBlank = (text: string | null) => text === null || text.trim() === '';

/**
 * The business rules of a submission that the contract's schema cannot state (FR-2.6, FR-2.7),
 * all reported together. The schema already refuses missing keys and empty text; these catch
 * text that is only spaces, which says nothing.
 * A normal request with a reason is refused rather than having its reason dropped, because the
 * server never changes input silently, and a stored reason would make a normal request look urgent.
 */
export function submissionErrors(
  definition: ServiceTypeDefinition,
  fields: SubmissionFields,
): FieldError[] {
  const errors: FieldError[] = [];
  if (isBlank(fields.subject)) errors.push({ field: 'subject', code: 'required' });
  if (isBlank(fields.description)) errors.push({ field: 'description', code: 'required' });
  if (fields.priority === 'urgent' && isBlank(fields.urgentReason)) {
    errors.push({ field: 'urgentReason', code: 'required_when_urgent' });
  }
  if (fields.priority === 'normal' && fields.urgentReason !== null) {
    errors.push({ field: 'urgentReason', code: 'invalid_value' });
  }
  if (definition.attachmentRequired && fields.attachmentIds.length === 0) {
    errors.push({ field: 'attachmentIds', code: 'attachment_required' });
  }
  return errors;
}
