import type { Permission } from '../../core/permissions.ts';

/**
 * Version 1 of every service type (ADR 0004, FR-4.12).
 * Stage keys are stable and never reused; the frontend owns the labels.
 * Stages are listed in order, and "Rejected" is a state, not a stage, so it is not here.
 */

export const SERVICE_TYPE_KEYS = [
  'contract_review',
  'draft_contract',
  'legal_opinion',
  'investigation',
  'litigation_case',
] as const;

export type ServiceTypeKey = (typeof SERVICE_TYPE_KEYS)[number];

export type ServiceTypeDefinition = {
  key: ServiceTypeKey;
  version: number;
  attachmentRequired: boolean;
  /** False only for investigation: the GC logs it (FR-2.5, FR-3.3). */
  requesterCanSubmit: boolean;
  stages: { key: string; optional: boolean }[];
};

const stages = (keys: string[], optional: string[] = []) =>
  keys.map((key) => ({ key, optional: optional.includes(key) }));

export const SERVICE_TYPES: readonly ServiceTypeDefinition[] = [
  {
    key: 'contract_review',
    version: 1,
    attachmentRequired: true,
    requesterCanSubmit: true,
    stages: stages(['new', 'assigned', 'in_review', 'negotiation', 'approval', 'closed']),
  },
  {
    key: 'draft_contract',
    version: 1,
    attachmentRequired: false,
    requesterCanSubmit: true,
    stages: stages(['new', 'assigned', 'drafting', 'requester_review', 'approval', 'closed']),
  },
  {
    key: 'legal_opinion',
    version: 1,
    attachmentRequired: false,
    requesterCanSubmit: true,
    stages: stages(['new', 'assigned', 'research', 'drafting', 'approval', 'closed']),
  },
  {
    key: 'investigation',
    version: 1,
    attachmentRequired: false,
    requesterCanSubmit: false,
    stages: stages([
      'new',
      'assigned',
      'fact_gathering',
      'analysis',
      'report',
      'approval',
      'closed',
    ]),
  },
  {
    key: 'litigation_case',
    version: 1,
    attachmentRequired: false,
    requesterCanSubmit: true,
    stages: stages(
      [
        'new',
        'assigned',
        'case_preparation',
        'filed',
        'hearings',
        'judgment',
        'appeal',
        'enforcement',
        'closed',
      ],
      ['appeal'],
    ),
  },
];

/** The definitions a caller may see: investigation only for those who triage (FR-2.5, FR-R11). */
export function serviceTypesFor(permissions: readonly Permission[]): ServiceTypeDefinition[] {
  const mayTriage = permissions.includes('request.triage');
  return SERVICE_TYPES.filter((type) => type.key !== 'investigation' || mayTriage);
}

/** The current definition of a service type; every key in SERVICE_TYPE_KEYS has one. */
export function currentDefinition(key: ServiceTypeKey): ServiceTypeDefinition {
  const definition = SERVICE_TYPES.find((type) => type.key === key);
  if (!definition) throw new Error(`No definition for ${key}`);
  return definition;
}

/**
 * The definition a stored request was made under (ADR 0004): its rules are read from its own
 * version, so a later version never reinterprets it. Today only version 1 exists; an unknown
 * pair is a defect (a row the code cannot read), so it throws a plain Error, not a Refusal.
 */
export function definitionOf(key: ServiceTypeKey, version: number): ServiceTypeDefinition {
  const definition = SERVICE_TYPES.find((type) => type.key === key && type.version === version);
  if (!definition) throw new Error(`No definition for ${key} version ${version}`);
  return definition;
}
