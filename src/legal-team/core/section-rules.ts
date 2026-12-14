import type { FieldError } from '../../core/refusal.ts';

export type SectionInput = { name: string; managerId: string; handlerIds: readonly string[] };

const NAME_MAX = 100;

/**
 * A `SectionInput` as the commands store it, or the field errors that refuse it.
 * The name is trimmed and must keep at least one character: a name of only spaces counts as
 * missing, `required` (the schema only sees the untrimmed text, so "   " reaches us; the empty
 * string never does, since the schema's `minLength` answers it as `too_short` first), and it has
 * at most 100 characters, counted in code points as the schema counts them.
 * The manager may not also be a handler (`invalid_value` on that `handlerIds.N`).
 * Handler IDs are kept in the order given; the schema already refuses a repeated one
 * (`uniqueItems`).
 * Whether the people exist, are active, and hold the right role is the database's to answer.
 */
export function normaliseSectionInput(
  input: SectionInput,
): { input: SectionInput; errors: [] } | { input: null; errors: FieldError[] } {
  const name = input.name.trim();
  const errors: FieldError[] = [];
  const length = [...name].length;
  if (length < 1) errors.push({ field: 'name', code: 'required' });
  else if (length > NAME_MAX) errors.push({ field: 'name', code: 'too_long' });
  input.handlerIds.forEach((id, index) => {
    if (id === input.managerId)
      errors.push({ field: `handlerIds.${index}`, code: 'invalid_value' });
  });
  if (errors.length > 0) return { input: null, errors };
  return {
    input: { name, managerId: input.managerId, handlerIds: [...input.handlerIds] },
    errors: [],
  };
}
