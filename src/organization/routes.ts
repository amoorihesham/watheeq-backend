import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import type { BuiltInDay } from '../core/calendar/calendar-day.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { acceptCalendarSuggestion } from './commands/accept-calendar-suggestion.ts';
import { addCalendarDay } from './commands/add-calendar-day.ts';
import { addEmailDomain } from './commands/add-email-domain.ts';
import { changeCalendarDayYear } from './commands/change-calendar-day-year.ts';
import { getTenantExport } from './commands/get-tenant-export.ts';
import { removeCalendarDay } from './commands/remove-calendar-day.ts';
import { removeEmailDomain } from './commands/remove-email-domain.ts';
import { resetCalendarDayYear } from './commands/reset-calendar-day-year.ts';
import { updateCalendar } from './commands/update-calendar.ts';
import { updateCalendarDay } from './commands/update-calendar-day.ts';
import { updateSlaPolicy } from './commands/update-sla-policy.ts';
import type { SlaPolicy } from './core/default-sla-policies.ts';
import {
  getCalendar,
  getCalendarDay,
  getCalendarDayYear,
  getEmailDomain,
  getSlaPolicy,
  listCalendarDays,
  listCalendarSuggestions,
  listEmailDomains,
  listSlaPolicies,
} from './settings.ts';

type DayBody = Parameters<typeof addCalendarDay>[2];
/** `registerOperation` has turned `repeatYear` into a number. */
type YearParams = { id: string; repeatYear: number };

/** The organization operations: the tenant's own setup. */
export function registerOrganizationRoutes(app: FastifyInstance, deps: Deps) {
  registerOperation(app, 'getTenantExport', async (request) =>
    getTenantExport(deps, actorOf(request)),
  );

  registerOperation(app, 'listEmailDomains', async (request) =>
    listEmailDomains(deps, actorOf(request)),
  );

  registerOperation(app, 'addEmailDomain', async (request, reply) => {
    const actor = actorOf(request);
    const id = await addEmailDomain(deps, actor, request.body as { domain: string });
    return reply.code(201).send(await getEmailDomain(deps, actor, id));
  });

  registerOperation(app, 'removeEmailDomain', async (request, reply) => {
    const { id } = request.params as { id: string };
    await removeEmailDomain(deps, actorOf(request), { domainId: id });
    return reply.code(204).send();
  });

  registerOperation(app, 'getCalendar', async (request) => getCalendar(deps, actorOf(request)));

  registerOperation(app, 'updateCalendar', async (request) => {
    const actor = actorOf(request);
    await updateCalendar(deps, actor, request.body as Parameters<typeof updateCalendar>[2]);
    return getCalendar(deps, actor);
  });

  registerOperation(app, 'listCalendarDays', async (request) =>
    listCalendarDays(deps, actorOf(request), request.query as { year?: number }),
  );

  registerOperation(app, 'addCalendarDay', async (request, reply) => {
    const actor = actorOf(request);
    const id = await addCalendarDay(deps, actor, request.body as DayBody);
    return reply.code(201).send(await getCalendarDay(deps, actor, id));
  });

  registerOperation(app, 'updateCalendarDay', async (request) => {
    const actor = actorOf(request);
    const { id } = request.params as { id: string };
    await updateCalendarDay(deps, actor, { dayId: id, ...(request.body as DayBody) });
    return getCalendarDay(deps, actor, id);
  });

  registerOperation(app, 'removeCalendarDay', async (request, reply) => {
    const { id } = request.params as { id: string };
    await removeCalendarDay(deps, actorOf(request), { dayId: id });
    return reply.code(204).send();
  });

  registerOperation(app, 'changeCalendarDayYear', async (request) => {
    const actor = actorOf(request);
    const { id, repeatYear } = request.params as YearParams;
    const { startDate, lengthDays } = request.body as { startDate: string; lengthDays: number };
    const year = { dayId: id, repeatYear };
    await changeCalendarDayYear(deps, actor, { ...year, startDate, lengthDays });
    return getCalendarDayYear(deps, actor, year);
  });

  registerOperation(app, 'resetCalendarDayYear', async (request, reply) => {
    const { id, repeatYear } = request.params as YearParams;
    await resetCalendarDayYear(deps, actorOf(request), { dayId: id, repeatYear });
    return reply.code(204).send();
  });

  registerOperation(app, 'listCalendarSuggestions', async (request) =>
    listCalendarSuggestions(deps, actorOf(request)),
  );

  registerOperation(app, 'acceptCalendarSuggestion', async (request, reply) => {
    const actor = actorOf(request);
    const { builtIn } = request.params as { builtIn: BuiltInDay };
    const id = await acceptCalendarSuggestion(deps, actor, { builtIn });
    return reply.code(201).send(await getCalendarDay(deps, actor, id));
  });

  registerOperation(app, 'listSlaPolicies', async (request) =>
    listSlaPolicies(deps, actorOf(request)),
  );

  registerOperation(app, 'updateSlaPolicy', async (request) => {
    const actor = actorOf(request);
    const key = request.params as Pick<SlaPolicy, 'serviceType' | 'priority'>;
    const body = request.body as Pick<SlaPolicy, 'slaWorkingDays' | 'noticeWorkingHours'>;
    await updateSlaPolicy(deps, actor, {
      ...key,
      slaWorkingDays: body.slaWorkingDays,
      noticeWorkingHours: body.noticeWorkingHours,
    });
    return getSlaPolicy(deps, actor, key);
  });
}
