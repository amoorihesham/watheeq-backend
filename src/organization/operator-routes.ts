import type { FastifyInstance } from 'fastify';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { operatorOf } from '../operators/session-hook.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { changeTenantAdminInvite } from './commands/change-tenant-admin-invite.ts';
import { type CreateTenantInput, createTenant } from './commands/create-tenant.ts';
import { renameTenant } from './commands/rename-tenant.ts';
import { resendTenantAdminInvite } from './commands/resend-tenant-admin-invite.ts';
import { resumeTenant } from './commands/resume-tenant.ts';
import { suspendTenant } from './commands/suspend-tenant.ts';
import { type ListTenantsQuery, listTenants } from './list-tenants.ts';
import { getTenantView } from './tenant-view.ts';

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
    'renameTenant',
    async (request) => {
      const { id } = request.params as { id: string };
      await renameTenant(deps, operatorOf(request), id, request.body as { name: string });
      const tenant = await getTenantView(deps, id);
      if (!tenant) throw new Refusal('not_found', 'not_found');
      return tenant;
    },
    contract,
  );

  registerOperation(
    scope,
    'resendTenantAdminInvite',
    async (request) => {
      const { id } = request.params as { id: string };
      await resendTenantAdminInvite(deps, operatorOf(request), id);
      const tenant = await getTenantView(deps, id);
      if (!tenant) throw new Refusal('not_found', 'not_found');
      return tenant;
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
      const tenant = await getTenantView(deps, id);
      if (!tenant) throw new Refusal('not_found', 'not_found');
      return tenant;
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
        const tenant = await getTenantView(deps, id);
        if (!tenant) throw new Refusal('not_found', 'not_found');
        return tenant;
      },
      contract,
    );
  }
}
