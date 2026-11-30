import { permissionsOf } from '../../src/core/permissions.ts';
import type { Deps } from '../../src/deps.ts';
import { createRequest } from '../../src/requests/commands/create-request.ts';
import { addRequester } from './tenant.ts';

/**
 * A new requester on the tenant's domain and one normal legal_opinion request they submitted,
 * waiting for triage, built through the same command the API uses.
 */
export async function submitRequest(
  deps: Pick<Deps, 'db' | 'now'>,
  tenant: { tenantId: string; domain: string },
  requesterName: string,
) {
  const requester = await addRequester(deps, tenant, requesterName);
  const { id, reference } = await createRequest(
    deps,
    {
      tenantId: tenant.tenantId,
      userId: requester.id,
      roles: ['requester'],
      permissions: permissionsOf(['requester']),
    },
    {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'Does the new overtime policy comply with the labour law?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    },
  );
  return { id, reference, requester };
}
