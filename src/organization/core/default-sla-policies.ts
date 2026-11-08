/**
 * The deadlines every tenant starts with (FR-1.4), editable later by the GC.
 * SLA in working days, notice time in working hours; requests copy them at submit and accept (FR-1.5).
 */

export type SlaPolicy = {
  serviceType:
    | 'contract_review'
    | 'draft_contract'
    | 'legal_opinion'
    | 'investigation'
    | 'litigation_case';
  priority: 'normal' | 'urgent';
  slaWorkingDays: number;
  noticeWorkingHours: number;
};

const NOTICE_HOURS = { normal: 8, urgent: 2 } as const;

/** FR-1.4 rows as written in the PRD: service type, SLA normal, SLA urgent. */
const TABLE = [
  ['contract_review', 5, 2],
  ['draft_contract', 7, 3],
  ['legal_opinion', 10, 4],
  ['investigation', 20, 10],
  ['litigation_case', 15, 5],
] as const;

export const DEFAULT_SLA_POLICIES: readonly SlaPolicy[] = TABLE.flatMap(
  ([serviceType, normal, urgent]) => [
    {
      serviceType,
      priority: 'normal',
      slaWorkingDays: normal,
      noticeWorkingHours: NOTICE_HOURS.normal,
    },
    {
      serviceType,
      priority: 'urgent',
      slaWorkingDays: urgent,
      noticeWorkingHours: NOTICE_HOURS.urgent,
    },
  ],
);
