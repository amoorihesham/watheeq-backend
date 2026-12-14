import type { Actor } from '../../src/core/actor.ts';
import { permissionsOf, type Role } from '../../src/core/permissions.ts';
import type { Deps } from '../../src/deps.ts';
import { acceptRequest } from '../../src/requests/commands/accept-request.ts';
import { createRequest } from '../../src/requests/commands/create-request.ts';
import { editRequestInTriage } from '../../src/requests/commands/edit-request-in-triage.ts';
import type { ServiceTypeKey } from '../../src/requests/core/service-types.ts';
import { seedSection } from './sections.ts';
import { addRequester, addUser, makeTenantWithoutSection } from './tenant.ts';

export const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

/**
 * A tenant for the section path of approval (FR-5.9 to FR-5.11): Mona manages "Commercial" with
 * Omar, Lina manages "Disputes" with Ivan, Hana is in no section, and Zed is a section manager in
 * none. Requests are accepted through the real command, so the stamp is the one accept writes.
 */
export async function makeApprovalFixture(deps: Deps) {
  const tenant = await makeTenantWithoutSection(deps);
  const { tenantId } = tenant;
  const gc = actorOf(tenantId, tenant.gc.id, ['gc']);
  const admin = actorOf(tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
  const sara = actorOf(tenantId, (await addRequester(deps, tenant, 'Sara')).id, ['requester']);
  const mona = actorOf(tenantId, (await addUser(deps, tenant, 'Mona', 'section_manager')).id, [
    'section_manager',
  ]);
  const lina = actorOf(tenantId, (await addUser(deps, tenant, 'Lina', 'section_manager')).id, [
    'section_manager',
  ]);
  const zed = actorOf(tenantId, (await addUser(deps, tenant, 'Zed', 'section_manager')).id, [
    'section_manager',
  ]);
  const nadia = actorOf(tenantId, (await addUser(deps, tenant, 'Nadia', 'section_manager')).id, [
    'section_manager',
  ]);
  const omar = actorOf(tenantId, tenant.handlerOne.id, ['handler']);
  const hana = actorOf(tenantId, tenant.handlerTwo.id, ['handler']);
  const ivan = actorOf(tenantId, (await addUser(deps, tenant, 'Ivan', 'handler')).id, ['handler']);
  const commercial = await seedSection(deps, tenantId, 'Commercial', {
    managerId: mona.userId,
    handlerIds: [omar.userId],
  });
  await seedSection(deps, tenantId, 'Disputes', {
    managerId: lina.userId,
    handlerIds: [ivan.userId],
  });

  /** A request of `requester`, accepted by `handler` and put straight at `stageKey`. */
  async function openAt(
    serviceType: ServiceTypeKey,
    stageKey: string,
    handler: Actor,
    requester: Actor = sara,
  ) {
    const input = {
      priority: 'normal' as const,
      urgentReason: null,
      subject: 'Supply agreement',
      description: 'Please review the supply agreement.',
    };
    // Only the GC files an investigation, so it is created as theirs, never edited from another type.
    const investigation = serviceType === 'investigation';
    const { id } = await createRequest(deps, investigation ? gc : requester, {
      ...input,
      serviceType: investigation ? 'investigation' : 'legal_opinion',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    if (!investigation && serviceType !== 'legal_opinion')
      await editRequestInTriage(deps, gc, id, { ...input, serviceType });
    await acceptRequest(deps, gc, id, { handlerId: handler.userId });
    await deps.db
      .updateTable('requests')
      .set({ stage_key: stageKey })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
    return id;
  }

  const requestRow = (id: string) =>
    deps.db
      .selectFrom('requests')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

  /** The manager of "Commercial" changes before the next read: Mona leaves it, Nadia takes over. */
  async function replaceCommercialManager() {
    await deps.db
      .deleteFrom('section_members')
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', mona.userId)
      .execute();
    await deps.db
      .insertInto('section_members')
      .values({
        tenant_id: tenantId,
        user_id: nadia.userId,
        section_id: commercial,
        is_manager: true,
      })
      .execute();
  }

  return {
    tenantId,
    domain: tenant.domain,
    gc,
    admin,
    sara,
    mona,
    lina,
    zed,
    nadia,
    omar,
    hana,
    ivan,
    openAt,
    requestRow,
    replaceCommercialManager,
  };
}

export type ApprovalFixture = Awaited<ReturnType<typeof makeApprovalFixture>>;
