import { hashPassword } from '../auth/password.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { acceptCalendarSuggestion } from '../organization/commands/accept-calendar-suggestion.ts';
import { provisionTenant } from '../organization/commands/provision-tenant.ts';
import { listCalendarSuggestions } from '../organization/settings.ts';
import { loadConfig } from '../platform/config/config.ts';
import { createDb } from '../platform/db/db.ts';
import { clockFor } from '../platform/time/now.ts';
import { acceptRequest } from '../requests/commands/accept-request.ts';
import { createRequest } from '../requests/commands/create-request.ts';
import { deactivateUser } from '../users/commands/deactivate-user.ts';
import { acme, DEMO_PASSWORD } from './demo-tenant.ts';

// An operator script builds the parts it needs itself. The clock honours WATHEEQ_NOW, so a
// pinned demo picks each holiday at its next date from the pinned one.
const config = loadConfig();
if (!config.devShortcutsAllowed) {
  console.error('The demo seed runs only when NODE_ENV is development or test.');
  process.exit(1);
}
// One hash for all four users: they share the password on purpose, and each hash costs ~230 ms.
const ACME = acme(await hashPassword(DEMO_PASSWORD, config.PASSWORD_LOG2_N));
const db = createDb(config);
const now = clockFor(config.WATHEEQ_NOW);

// The profile's two disposable accounts (docs/test-profile.md "Seed"). They are added here, not
// in `demoTenant()`, so the shared builder behind `makeTenant()` and every vitest roster count
// stay as they are (phase 9 plan, T19). Both are handlers: the first is working a request, the
// second is already deactivated.
const LEAVER = { email: 'leaver@acme.sa', name: 'Acme Leaver', role: 'handler' } as const;
const FORMER = { email: 'former@acme.sa', name: 'Acme Former', role: 'handler' } as const;
const passwordHash = ACME.input.users[0]?.passwordHash ?? null;
const profileUsers = [LEAVER, FORMER].map((user) => ({
  email: user.email,
  name: user.name,
  roles: [user.role],
  passwordHash,
}));

const LEAVER_SUBJECT = 'Leaver request';

function actorOf(tenantId: string, userId: string, roles: Role[]): Actor {
  return { tenantId, userId, roles, permissions: permissionsOf(roles) };
}

/**
 * Real commands, so the state is the state the API produces: the IT Admin picks every holiday and
 * Ramadan still suggested (FR-1.13), `commercial@acme.sa` submits a request, the GC accepts it for
 * the leaver (so it is open and the leaver handles it), and the IT Admin deactivates the former.
 * Each step runs only if its result is missing, so a rerun after a failure in the middle finishes
 * the work and a rerun on a complete tenant changes nothing.
 * Returns whether it changed anything.
 */
async function seedProfileState(tenantId: string, ids: Map<string, string>): Promise<boolean> {
  const idOf = (email: string) => {
    const id = ids.get(email);
    if (id === undefined) throw new Error(`Seed user ${email} is missing`);
    return id;
  };
  const deps = { db, now };
  const requester = actorOf(tenantId, idOf('commercial@acme.sa'), ['handler']);
  const gc = actorOf(tenantId, idOf('gc@acme.sa'), ['gc']);
  const it = actorOf(tenantId, idOf('it@acme.sa'), ['it_admin']);
  let changed = false;

  for (const { builtIn } of (await listCalendarSuggestions(deps, it)).items) {
    await acceptCalendarSuggestion(deps, it, { builtIn });
    changed = true;
  }

  const existing = await db
    .selectFrom('requests')
    .select(['id', 'handler_id'])
    .where('tenant_id', '=', tenantId)
    .where('confirmed_subject', '=', LEAVER_SUBJECT)
    .executeTakeFirst();
  let requestId = existing?.id;
  if (requestId === undefined) {
    ({ id: requestId } = await createRequest(deps, requester, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: LEAVER_SUBJECT,
      description: 'An open request for leaver@acme.sa, for the lifecycle tests of the profile.',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    }));
    changed = true;
  }
  if (existing?.handler_id === undefined || existing.handler_id === null) {
    await acceptRequest(deps, gc, requestId, { handlerId: idOf(LEAVER.email) });
    changed = true;
  }

  const former = await db
    .selectFrom('users')
    .select('status')
    .where('id', '=', idOf(FORMER.email))
    .executeTakeFirst();
  if (former?.status !== 'deactivated') {
    await deactivateUser(deps, it, idOf(FORMER.email));
    changed = true;
  }
  return changed;
}

try {
  const result = await provisionTenant(
    { db, now },
    { ...ACME.input, users: [...ACME.input.users, ...profileUsers] },
  );
  const users = result.created
    ? result.users
    : await db
        .selectFrom('users')
        .select(['id', 'email'])
        .where('tenant_id', '=', result.tenantId)
        .execute();
  const ids = new Map(users.flatMap((u) => (u.email === null ? [] : [[u.email, u.id] as const])));
  const profileChanged = await seedProfileState(result.tenantId, ids);
  if (result.created) {
    console.log(`Seeded ${ACME.input.name} (${ACME.input.domain}), tenant ${result.tenantId}`);
    for (const user of [...ACME.input.users, ...profileUsers]) {
      console.log(`  ${user.email}: ${user.roles.join(', ')}`);
    }
    console.log(`  password for all: ${DEMO_PASSWORD} (development only)`);
  } else if (profileChanged) {
    console.log(`${ACME.input.domain} existed; finished the profile state of ${result.tenantId}`);
  } else {
    console.log(
      `${ACME.input.domain} already belongs to tenant ${result.tenantId}; nothing changed`,
    );
  }
} finally {
  await db.destroy();
}
