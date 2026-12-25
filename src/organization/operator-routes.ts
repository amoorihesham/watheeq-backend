import type { FastifyInstance } from 'fastify';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { operatorOf } from '../operators/session-hook.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { cancelTenantEnd } from './commands/cancel-tenant-end.ts';
import { changeTenantAdminInvite } from './commands/change-tenant-admin-invite.ts';
import { type CreateTenantInput, createTenant } from './commands/create-tenant.ts';
import { renameTenant } from './commands/rename-tenant.ts';
import { resendTenantAdminInvite } from './commands/resend-tenant-admin-invite.ts';
import { resumeTenant } from './commands/resume-tenant.ts';
import { type SetTenantContactsInput, setTenantContacts } from './commands/set-tenant-contacts.ts';
import { type SetTenantEndDateInput, setTenantEndDate } from './commands/set-tenant-end-date.ts';
import { suspendTenant } from './commands/suspend-tenant.ts';
import { listTenantDeletionRuns } from './list-tenant-deletion-runs.ts';
import { type ListTenantsQuery, listTenants } from './list-tenants.ts';
import { getTenantView } from './tenant-view.ts';

/**
 * The view a command's reply shows. The command found the tenant, and tenants are never
 * hard-deleted (a deleted one stays as a tombstone), so a missing one is a bug: a 500, not a 404.
 */
async function viewAfterCommand(deps: Deps, tenantId: string) {
  const tenant = await getTenantView(deps, tenantId);
  if (!tenant) throw new Error(`tenant ${tenantId} is gone after its command ran`);
  return tenant;
}

/**
 * The tenant operations of the operator API, on the operator host's scope. The operator session
 * hook is registered by `operators/operator-routes.ts`, which `app.ts` registers first.
 */
export function registerOrganizationOperatorRoutes(scope: FastifyInstance, deps: Deps) {
  const contract = scope.operatorContract;

  registerOperation(
    scope,
    'createTenant',
    async (request, reply) => {
      const tenantId = await createTenant(
        deps,
        operatorOf(request),
        request.body as CreateTenantInput,
      );
      return reply.code(201).send(await getTenantView(deps, tenantId));
    },
    contract,
  );

  registerOperation(
    scope,
    'listTenants',
    async (request) => listTenants(deps, request.query as ListTenantsQuery),
    contract,
  );

  registerOperation(
    scope,
    'getTenant',
    async (request) => {
      const { id } = request.params as { id: string };
      const tenant = await getTenantView(deps, id);
      if (!tenant) throw new Refusal('not_found', 'not_found');
      return tenant;
    },
    contract,
  );

  registerOperation(
    scope,
    'listTenantDeletionRuns',
    async (request) => {
      const { id } = request.params as { id: string };
      const runs = await listTenantDeletionRuns(deps, id);
      if (!runs) throw new Refusal('not_found', 'not_found');
      return runs;
    },
    contract,
  );

  registerOperation(
    scope,
    'renameTenant',
    async (request) => {
      const { id } = request.params as { id: string };
      await renameTenant(deps, operatorOf(request), id, request.body as { name: string });
      return viewAfterCommand(deps, id);
    },
    contract,
  );

  registerOperation(
    scope,
    'resendTenantAdminInvite',
    async (request) => {
      const { id } = request.params as { id: string };
      await resendTenantAdminInvite(deps, operatorOf(request), id);
      return viewAfterCommand(deps, id);
    },
    contract,
  );

  registerOperation(
    scope,
    'changeTenantAdminInvite',
    async (request) => {
      const { id } = request.params as { id: string };
      await changeTenantAdminInvite(
        deps,
        operatorOf(request),
        id,
        request.body as { adminEmail: string },
      );
      return viewAfterCommand(deps, id);
    },
    contract,
  );

  registerOperation(
    scope,
    'setTenantContacts',
    async (request) => {
      const { id } = request.params as { id: string };
      await setTenantContacts(
        deps,
        operatorOf(request),
        id,
        request.body as SetTenantContactsInput,
      );
      return viewAfterCommand(deps, id);
    },
    contract,
  );

  registerOperation(
    scope,
    'setTenantEndDate',
    async (request) => {
      const { id } = request.params as { id: string };
      await setTenantEndDate(deps, operatorOf(request), id, request.body as SetTenantEndDateInput);
      return viewAfterCommand(deps, id);
    },
    contract,
  );

  registerOperation(
    scope,
    'cancelTenantEnd',
    async (request) => {
      const { id } = request.params as { id: string };
      await cancelTenantEnd(deps, operatorOf(request), id, request.log);
      return viewAfterCommand(deps, id);
    },
    contract,
  );

  for (const [operationId, run] of [
    ['suspendTenant', suspendTenant],
    ['resumeTenant', resumeTenant],
  ] as const) {
    registerOperation(
      scope,
      operationId,
      async (request) => {
        const { id } = request.params as { id: string };
        await run(deps, operatorOf(request), id);
        return viewAfterCommand(deps, id);
      },
      contract,
    );
  }
}
