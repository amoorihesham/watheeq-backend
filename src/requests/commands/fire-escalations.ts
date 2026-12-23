import type { WorkingCalendar } from '../../core/calendar/working-calendar.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import type { RequestTemplate } from '../../notifications/core/email-templates.ts';
import { findQuietTenantIds, findTenantAccess } from '../../organization/tenant-access.ts';
import { getWorkingCalendar } from '../../organization/working-calendar.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { findTenantGcId } from '../../users/tenant-gc.ts';
import { dueEscalations, type EscalationLevel } from '../core/escalation-rule.ts';
import type { ClockFacts } from '../core/request-clock.ts';
import {
  findFiredLevelsByRequest,
  findPausesByRequest,
  insertEscalation,
  lockRequestForEscalation,
  selectEscalationCandidates,
} from '../queries.ts';

/** The levels the rule never emails (FR-6.8, FR-6.9); every other level, present or added, emails. */
type InAppOnlyLevel = 'notice_at_risk' | 'sla_at_risk';
type EmailedLevel = Exclude<EscalationLevel, InAppOnlyLevel>;

/**
 * The email each emailed level sends. The type needs a template for every level that is not
 * in-app only, so a level added to the rule without one here fails to compile.
 */
const EMAIL_TEMPLATE_OF: Record<EmailedLevel, RequestTemplate> = {
  sla_breached: 'sla_breached',
  sla_breached_escalated: 'sla_breached_escalated',
  notice_breached: 'notice_breached',
};

function emailTemplateOf(level: EscalationLevel): RequestTemplate {
  if (level === 'notice_at_risk' || level === 'sla_at_risk') {
    throw new Error(`Level ${level} is in-app only but the rule asked to email it`);
  }
  return EMAIL_TEMPLATE_OF[level];
}

/** The part of the sweep's logger the listing uses. */
export type ListingLog = { error(fields: object, message: string): void };

/** One request the sweep checks, with everything the escalation rule needs, as read when listed. */
export type EscalationCandidate = {
  tenantId: string;
  id: string;
  handlerId: string | null;
  facts: ClockFacts;
  /**
   * Read at listing time, outside any lock, so it may be stale by the time the request is fired.
   * That is safe: the escalation insert (ON CONFLICT DO NOTHING RETURNING) decides who notifies.
   */
  firedLevels: readonly EscalationLevel[];
  /** The tenant's calendar, read once per tenant per pass. */
  calendar: WorkingCalendar;
  /** The tenant's GC; a tenant with none is logged once and its requests are not listed. */
  gcId: string;
};

/** What the listing reads for one tenant besides its requests. */
async function readTenant(db: Deps['db'], tenantId: string, ids: string[], at: Date) {
  const [pauses, fired, calendar, gcId] = await Promise.all([
    findPausesByRequest(db, tenantId, ids),
    findFiredLevelsByRequest(db, tenantId, ids),
    getWorkingCalendar(db, tenantId),
    findTenantGcId(db, tenantId, at),
  ]);
  return { pauses, fired, calendar, gcId };
}

/**
 * Every waiting-triage and open request, with its clock facts, fired levels, and its tenant's
 * calendar and GC. A list only: each is locked and its state read again before anything fires.
 * Everything but the requests (the GC too) is read once per tenant, so a pass costs a few queries
 * per tenant, not per request. The stamped section's manager is not read here: it decides who is
 * told, not whether a level is due, so `fireEscalations` reads it under the lock. A tenant with no GC is a defect: it is logged once per pass and its requests
 * are skipped, instead of throwing once per request.
 */
export async function listEscalationCandidates(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  log: ListingLog,
): Promise<EscalationCandidate[]> {
  const rows = await selectEscalationCandidates(db);

  const byTenant = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byTenant.get(row.tenant_id) ?? [];
    list.push(row);
    byTenant.set(row.tenant_id, list);
  }

  const at = now();
  // A suspended, read-only, or deleting tenant is skipped without recording anything, so what
  // crossed meanwhile fires on the first pass after it is open again (FR-O5.2, Q2).
  const quiet = await findQuietTenantIds(db, [...byTenant.keys()], at);
  const candidates: EscalationCandidate[] = [];
  for (const [tenantId, tenantRows] of byTenant) {
    if (quiet.has(tenantId)) continue;
    const ids = tenantRows.map((row) => row.id);
    let tenantReads: Awaited<ReturnType<typeof readTenant>>;
    try {
      tenantReads = await readTenant(db, tenantId, ids, at);
    } catch (error) {
      // One tenant's defect must not stop every other tenant's alerts (NFR-8).
      log.error({ tenantId, error }, 'sweep: tenant could not be read, its requests are skipped');
      continue;
    }
    const { pauses, fired, calendar, gcId } = tenantReads;
    if (gcId === null) {
      log.error(
        { tenantId, requests: tenantRows.length },
        'sweep: tenant has no GC, its requests are skipped',
      );
      continue;
    }
    for (const row of tenantRows) {
      candidates.push({
        tenantId,
        id: row.id,
        handlerId: row.handler_id,
        facts: {
          state: row.state,
          submittedAt: row.submitted_at,
          noticeMinutes: row.notice_minutes,
          acceptedAt: row.accepted_at,
          slaMinutes: row.sla_minutes,
          pauses: pauses.get(row.id) ?? [],
        },
        firedLevels: fired.get(row.id) ?? [],
        calendar,
        gcId,
      });
    }
  }
  return candidates;
}

/**
 * Fires the escalation levels one request owes now (FR-6.1 to FR-6.9), each at most once (FR-6.5),
 * and returns the levels this call recorded.
 *
 * First a check on the listed facts, with no lock: most requests owe nothing on most passes, and
 * they are never locked, so the sweep does not queue behind (or hold up) people's own commands.
 *
 * Then, in one transaction: lock the row, read its state, handler, and pauses again as committed,
 * and ask the rule again. A request closed, rejected, or accepted since the listing is judged as it
 * is now. Each due level is inserted with ON CONFLICT DO NOTHING; only a level this call inserted
 * is notified, so a level fired by an earlier pass or by reassign never alerts twice, even when
 * the listed `firedLevels` is stale. The levels, notifications, and emails commit together: if any
 * write fails, all roll back, and the next pass fires them (at-least-once, made safe by the
 * receipt). Anything thrown is a defect and propagates to the sweep.
 */
export async function fireEscalations(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  candidate: EscalationCandidate,
): Promise<EscalationLevel[]> {
  const { tenantId, id, calendar, gcId, firedLevels } = candidate;

  const listed = dueEscalations({
    facts: candidate.facts,
    handlerId: candidate.handlerId,
    firedLevels,
    calendar,
    gcId,
    // Who is told never changes whether a level is due, so the pre-check needs no manager; the
    // manager is read under the lock below, where the recipient is judged.
    sectionManagerId: null,
    now: now(),
  });
  if (listed.due.length === 0) return [];

  return db.transaction().execute(async (tx) => {
    const request = await lockRequestForEscalation(tx, tenantId, id);
    // Read after the lock, so a pass that waited for a command is never stamped before it.
    const at = now();
    if (!request) return [];
    // A suspension that committed since the listing silences this pass too.
    if ((await findTenantAccess(tx, tenantId, at)) !== 'open') return [];
    const pauses = await findPausesByRequest(tx, tenantId, [id]);
    // The stamp and the manager as committed now: who is alerted is judged when the level fires.
    const sectionManagerId = await findManagerOfStamp(tx, tenantId, request.section_id);

    const { due } = dueEscalations({
      facts: {
        state: request.state,
        submittedAt: request.submitted_at,
        noticeMinutes: request.notice_minutes,
        acceptedAt: request.accepted_at,
        slaMinutes: request.sla_minutes,
        pauses: pauses.get(id) ?? [],
      },
      handlerId: request.handler_id,
      firedLevels,
      calendar,
      gcId,
      sectionManagerId,
      now: at,
    });

    const recorded: EscalationLevel[] = [];
    const write = { db: tx, now: fixedNow(at) };
    for (const { level, notify } of due) {
      if (!(await insertEscalation(tx, { tenantId, requestId: id, level, at }))) continue;
      recorded.push(level);
      // FR-6.7: recorded so it never fires later, but nobody is alerted.
      if (notify === null) continue;
      await notifyUser(write, { tenantId, userId: notify.recipientId, kind: level, requestId: id });
      if (notify.channels.includes('email')) {
        await queueEmail(write, {
          tenantId,
          userId: notify.recipientId,
          template: emailTemplateOf(level),
          requestId: id,
          linkPath: `/requests/${id}`,
        });
      }
    }
    return recorded;
  });
}
