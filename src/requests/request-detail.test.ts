import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../test/support/deps.ts';
import { addRequester, makeTenant } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { Refusal } from '../core/refusal.ts';
import { acceptRequest } from './commands/accept-request.ts';
import { closeRequest } from './commands/close-request.ts';
import { createRequest } from './commands/create-request.ts';
import { editRequestInTriage } from './commands/edit-request-in-triage.ts';
import { moveRequestStage } from './commands/move-request-stage.ts';
import { SERVICE_TYPE_KEYS, SERVICE_TYPES, type ServiceTypeKey } from './core/service-types.ts';
import { getRequestDetail } from './request-detail.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let gc: Actor;
let handler: Actor;
let sara: Actor;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

beforeAll(async () => {
  acme = await makeTenant(t.deps);
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
  handler = actorOf(acme.tenantId, acme.handlerOne.id, ['handler']);
  const saraRow = await addRequester(t.deps, acme, 'Sara');
  sara = actorOf(acme.tenantId, saraRow.id, ['requester']);
});

/**
 * An open request assigned to `handler`, of this type and at this stage. Type and stage are set
 * on the row after accept, because triage cannot make a request an investigation and walking
 * every stage through moves would test the moves, not the lists.
 */
async function openAt(serviceType: ServiceTypeKey, stageKey: string) {
  const { id } = await createRequest(t.deps, sara, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Overtime policy for Ramadan',
    description: 'Does the new overtime policy comply with the labour law?',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  });
  await acceptRequest(t.deps, gc, id, { handlerId: handler.userId });
  await setStage(id, stageKey, serviceType);
  return id;
}

/** A request in triage, of this type; set on the row, since no requester may submit an investigation. */
async function inTriageAs(serviceType: ServiceTypeKey) {
  const { id } = await createRequest(t.deps, sara, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Overtime policy for Ramadan',
    description: 'Does the new overtime policy comply with the labour law?',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  });
  await setType(id, serviceType);
  return id;
}

async function setType(id: string, serviceType: ServiceTypeKey) {
  await t.deps.db
    .updateTable('requests')
    .set({ service_type: serviceType })
    .where('tenant_id', '=', acme.tenantId)
    .where('id', '=', id)
    .execute();
}

async function setStage(id: string, stageKey: string, serviceType?: ServiceTypeKey) {
  await t.deps.db
    .updateTable('requests')
    .set({ stage_key: stageKey, ...(serviceType && { service_type: serviceType }) })
    .where('tenant_id', '=', acme.tenantId)
    .where('id', '=', id)
    .execute();
}

/** True when the command ran, false when it was refused; anything else is a bug and rethrown. */
async function accepted(run: () => Promise<void>) {
  try {
    await run();
    return true;
  } catch (error) {
    if (error instanceof Refusal) return false;
    throw error;
  }
}

// The contract's promise (#17): what the detail lists is exactly what the commands accept, so the
// frontend never offers a target the server refuses or hides one it would take. Checked against
// the real commands, from every working stage of every type.
describe('allowedMoveTargets and allowedCloseOutcomes', () => {
  const cases = SERVICE_TYPES.flatMap((def) =>
    def.stages
      .filter((stage) => stage.key !== 'new' && stage.key !== 'closed')
      .map((stage) => [def.key, stage.key, def.stages.map((s) => s.key)] as const),
  );

  it.each(cases)(
    '%s at %s: move accepts exactly the listed targets',
    async (serviceType, from, stageKeys) => {
      const id = await openAt(serviceType, from);
      const { allowedMoveTargets } = await getRequestDetail(t.deps, handler, id);

      const acceptedTargets: string[] = [];
      for (const to of stageKeys) {
        await setStage(id, from);
        if (await accepted(() => moveRequestStage(t.deps, handler, id, { toStageKey: to })))
          acceptedTargets.push(to);
      }

      expect(allowedMoveTargets).toEqual(acceptedTargets);
    },
  );

  it.each(cases)(
    '%s at %s: close accepts exactly the listed outcomes',
    async (serviceType, from) => {
      const listedOn = await openAt(serviceType, from);
      const { allowedCloseOutcomes } = await getRequestDetail(t.deps, handler, listedOn);

      const acceptedOutcomes: string[] = [];
      for (const outcome of ['completed', 'withdrawn'] as const) {
        // A close that succeeds ends the request, so each outcome gets its own.
        const id = await openAt(serviceType, from);
        if (await accepted(() => closeRequest(t.deps, handler, id, { outcome })))
          acceptedOutcomes.push(outcome);
      }

      expect(allowedCloseOutcomes).toEqual(acceptedOutcomes);
    },
  );

  it('lists nothing for the requester, who may neither move nor close', async () => {
    const id = await openAt('litigation_case', 'enforcement');
    const detail = await getRequestDetail(t.deps, sara, id);
    expect(detail.allowedMoveTargets).toEqual([]);
    expect(detail.allowedCloseOutcomes).toEqual([]);
  });

  it('lists nothing once the request is closed', async () => {
    const id = await openAt('litigation_case', 'enforcement');
    await closeRequest(t.deps, handler, id, { outcome: 'completed' });
    const detail = await getRequestDetail(t.deps, handler, id);
    expect(detail.allowedMoveTargets).toEqual([]);
    expect(detail.allowedCloseOutcomes).toEqual([]);
  });
});

// The contract's promise (#38): the types the triage edit picker lists are exactly the types the
// edit accepts, from every current type, so the form and the 422 cannot disagree.
describe('allowedEditServiceTypes', () => {
  it.each(SERVICE_TYPE_KEYS)('from %s: edit accepts exactly the listed types', async (from) => {
    const id = await inTriageAs(from);
    const { allowedEditServiceTypes } = await getRequestDetail(t.deps, gc, id);

    const acceptedTypes: string[] = [];
    for (const serviceType of SERVICE_TYPES.map((type) => type.key)) {
      await setType(id, from);
      const edit = {
        serviceType,
        priority: 'normal' as const,
        urgentReason: null,
        subject: 'Overtime policy for Ramadan',
        description: 'Does the new overtime policy comply with the labour law?',
      };
      if (await accepted(() => editRequestInTriage(t.deps, gc, id, edit)))
        acceptedTypes.push(serviceType);
    }

    expect(allowedEditServiceTypes).toEqual(acceptedTypes);
  });

  // Only becoming an investigation is refused: one the GC logged may stay one or change type.
  it.each([
    ['legal_opinion', ['contract_review', 'draft_contract', 'legal_opinion', 'litigation_case']],
    [
      'investigation',
      ['contract_review', 'draft_contract', 'legal_opinion', 'investigation', 'litigation_case'],
    ],
  ] as const)('from %s lists %j', async (from, expected) => {
    const id = await inTriageAs(from);
    const detail = await getRequestDetail(t.deps, gc, id);
    expect(detail.allowedEditServiceTypes).toEqual(expected);
  });

  it('lists nothing for the requester, who may not edit', async () => {
    const id = await inTriageAs('legal_opinion');
    const detail = await getRequestDetail(t.deps, sara, id);
    expect(detail.allowedEditServiceTypes).toEqual([]);
  });

  it('lists nothing once the request leaves triage', async () => {
    const id = await openAt('legal_opinion', 'assigned');
    const detail = await getRequestDetail(t.deps, gc, id);
    expect(detail.allowedEditServiceTypes).toEqual([]);
  });
});
