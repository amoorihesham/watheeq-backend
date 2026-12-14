/**
 * The record-of-changes event for each section change (contract `AuditEvent`).
 * Pure, like `settings-events.ts`: the keys of the three `section.*` codes live in one file, and
 * the only person data an event can hold is an ID (ADR 0005). The keys are the ones the contract
 * shows in the reply; `manager` and `handlers` are stored as IDs and become `PersonRef`s when read.
 * Every key is always present; a pair `fromX` and `toX` holds the old and the new value of `X`.
 * A handler list is stored sorted, since a section's handlers are a set and two updates that name
 * the same people in another order must not look like a change.
 */

export type SectionEvent = {
  action: 'section.created' | 'section.updated' | 'section.deleted';
  targetType: 'section';
  targetId: string;
  data: { [key: string]: string | null | string[] };
};

/** A section as the events see it: IDs only; `managerId` is null for a section without a manager. */
export type SectionValues = {
  id: string;
  name: string;
  managerId: string | null;
  handlerIds: readonly string[];
};

function sorted(ids: readonly string[]): string[] {
  return [...ids].sort();
}

function sectionData(section: SectionValues) {
  return {
    name: section.name,
    manager: section.managerId,
    handlers: sorted(section.handlerIds),
  };
}

export function sectionCreated(section: SectionValues): SectionEvent {
  return {
    action: 'section.created',
    targetType: 'section',
    targetId: section.id,
    data: sectionData(section),
  };
}

/** Holds the values removed; the ID no longer points at a row. */
export function sectionDeleted(section: SectionValues): SectionEvent {
  return {
    action: 'section.deleted',
    targetType: 'section',
    targetId: section.id,
    data: sectionData(section),
  };
}

export function sectionUpdated(before: SectionValues, after: SectionValues): SectionEvent {
  if (before.id !== after.id) {
    throw new Error('A section event compares one section with itself');
  }
  const from = sectionData(before);
  const to = sectionData(after);
  return {
    action: 'section.updated',
    targetType: 'section',
    targetId: after.id,
    data: {
      fromName: from.name,
      toName: to.name,
      fromManager: from.manager,
      toManager: to.manager,
      fromHandlers: from.handlers,
      toHandlers: to.handlers,
    },
  };
}
