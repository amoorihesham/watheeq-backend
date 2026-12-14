import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { canListSections, canManageSections } from './core/policies.ts';
import { findSectionMembers, findSections } from './queries.ts';
import { findSectionIdOf } from './section-membership.ts';

type PersonRef = { id: string; name: string | null; erased: boolean };

/**
 * The tenant's sections, for `GET /sections`: every one for whoever manages sections
 * (`team.manage`), and for a section manager only the section they manage or belong to (an empty
 * list when they have none), since their oversight screen needs its name. Anyone else is 403.
 */
export async function listSections({ db }: Pick<Deps, 'db'>, actor: Actor) {
  if (!canListSections(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  if (canManageSections(actor.permissions))
    return { items: await readSections(db, actor.tenantId) };
  const own = await findSectionIdOf(db, actor.tenantId, actor.userId);
  return { items: own === null ? [] : await readSections(db, actor.tenantId, own) };
}

/** One of the tenant's sections as a `Section`, with no policy; 404 for any other ID. */
export async function readSection({ db }: Pick<Deps, 'db'>, tenantId: string, id: string) {
  const [section] = await readSections(db, tenantId, id);
  if (!section) throw new Refusal('not_found', 'not_found');
  return section;
}

async function readSections(db: Deps['db'], tenantId: string, onlyId?: string) {
  const sections = await findSections(db, tenantId, onlyId);
  const members = await findSectionMembers(
    db,
    tenantId,
    sections.map((s) => s.id),
  );
  const ref = (m: (typeof members)[number]): PersonRef => {
    const erased = m.erased_at !== null;
    return { id: m.user_id, name: erased ? null : m.name, erased };
  };
  return sections.map((section) => {
    const own = members.filter((m) => m.section_id === section.id);
    const manager = own.find((m) => m.is_manager);
    return {
      id: section.id,
      name: section.name,
      manager: manager ? ref(manager) : null,
      handlers: own.filter((m) => !m.is_manager).map(ref),
    };
  });
}
