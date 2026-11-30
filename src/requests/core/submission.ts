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

/** The text and priority fields every request carries, at submission and at triage edit. */
export type RequestFields = {
  priority: 'normal' | 'urgent';
  urgentReason: string | null;
  subject: string;
  description: string;
};

export type SubmissionFields = RequestFields & { attachmentIds: readonly string[] };

const isBlank = (text: string | null) => text === null || text.trim() === '';

/**
 * The rules of the contract's `RequestFields` that its schema cannot state (FR-2.6, FR-2.7),
 * all reported together. The same rules hold when the requester submits and when the GC
 * corrects the request at triage, so a confirmed value is never one a submission would refuse.
 * The schema already refuses missing keys and empty text; these catch text that is only spaces,
 * which says nothing.
 * A normal request with a reason is refused rather than having its reason dropped, because the
 * server never changes input silently, and a stored reason would make a normal request look urgent.
 */
export function requestFieldErrors(fields: RequestFields): FieldError[] {
  const errors: FieldError[] = [];
  if (isBlank(fields.subject)) errors.push({ field: 'subject', code: 'required' });
  if (isBlank(fields.description)) errors.push({ field: 'description', code: 'required' });
  if (fields.priority === 'urgent' && isBlank(fields.urgentReason)) {
    errors.push({ field: 'urgentReason', code: 'required_when_urgent' });
  }
  if (fields.priority === 'normal' && fields.urgentReason !== null) {
    errors.push({ field: 'urgentReason', code: 'invalid_value' });
  }
  return errors;
}

/**
 * May a triage edit change a request of type `from` to type `to`? Not to a new type that only
 * the GC logs. An investigation exists only when the GC logs it and chooses its requester
 * (FR-3.3, FR-R11); turning a submitted request into one would make whoever submitted it its
 * requester without that choice. A request that is already of such a type keeps it, so the GC
 * can still correct an investigation it logged.
 * The one home of this rule: the edit command and the detail's `allowedEditServiceTypes` both ask it.
 */
export function mayEditTypeTo(from: ServiceTypeDefinition, to: ServiceTypeDefinition): boolean {
  return to.requesterCanSubmit || to.key === from.key;
}

/**
 * The business rules of a triage edit: the type rule of `mayEditTypeTo`, then the field rules.
 * The type error comes first, as the type is the first field.
 */
export function triageEditErrors(
  from: ServiceTypeDefinition,
  to: ServiceTypeDefinition,
  fields: RequestFields,
): FieldError[] {
  return [
    ...(mayEditTypeTo(from, to) ? [] : [{ field: 'serviceType', code: 'invalid_value' }]),
    ...requestFieldErrors(fields),
  ];
}

/**
 * The business rules of a submission: the field rules, plus a file for the types that need one.
 * A triage edit skips the file rule, since the GC cannot attach files to someone else's request.
 */
export function submissionErrors(
  definition: ServiceTypeDefinition,
  fields: SubmissionFields,
): FieldError[] {
  const errors = requestFieldErrors(fields);
  if (definition.attachmentRequired && fields.attachmentIds.length === 0) {
    errors.push({ field: 'attachmentIds', code: 'attachment_required' });
  }
  return errors;
}
