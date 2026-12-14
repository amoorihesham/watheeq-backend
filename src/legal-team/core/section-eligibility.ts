import type { Role } from '../../core/permissions.ts';
import type { FieldError } from '../../core/refusal.ts';

/** What the rules know about a person named in a section: whether they may work, and in what role. */
export type SectionCandidate = {
  /** An active, not erased account. */
  active: boolean;
  /** The roles held now. */
  roles: readonly Role[];
};

/**
 * The people a `SectionInput` names who may not be there (`handler_not_eligible`). The manager
 * must be active and hold `section_manager`; each handler must be active and hold `handler`; the
 * GC is neither, since the GC is never in a section (the stamp's handover relies on it). A person
 * the tenant has no record of (an unknown ID, or another tenant's) is absent from `known` and is
 * refused the same way, so the answer never says whether the ID exists. Errors come manager
 * first, then each handler by index.
 */
export function ineligiblePeople(
  input: { managerId: string; handlerIds: readonly string[] },
  known: ReadonlyMap<string, SectionCandidate>,
): FieldError[] {
  const fits = (id: string, role: Role) => {
    const person = known.get(id);
    return (
      person !== undefined &&
      person.active &&
      person.roles.includes(role) &&
      !person.roles.includes('gc')
    );
  };
  const errors: FieldError[] = [];
  if (!fits(input.managerId, 'section_manager')) {
    errors.push({ field: 'managerId', code: 'handler_not_eligible' });
  }
  input.handlerIds.forEach((id, index) => {
    if (!fits(id, 'handler'))
      errors.push({ field: `handlerIds.${index}`, code: 'handler_not_eligible' });
  });
  return errors;
}
