import { provisionTenant } from '../organization/commands/provision-tenant.ts';
import { loadConfig } from '../platform/config/config.ts';
import { createDb } from '../platform/db/db.ts';
import { clockFor } from '../platform/time/now.ts';
import { ACME } from './demo-tenant.ts';

// An operator script builds the parts it needs itself. The clock honours WATHEEQ_NOW, so a
// pinned demo seeds the Hijri years around the pinned date.
const config = loadConfig();
const db = createDb(config);
try {
  const result = await provisionTenant({ db, now: clockFor(config.WATHEEQ_NOW) }, ACME.input);
  if (result.created) {
    console.log(`Seeded ${ACME.input.name} (${ACME.input.domain}), tenant ${result.tenantId}`);
    for (const user of ACME.input.users) console.log(`  ${user.email}: ${user.roles.join(', ')}`);
  } else {
    console.log(
      `${ACME.input.domain} already belongs to tenant ${result.tenantId}; nothing changed`,
    );
  }
} finally {
  await db.destroy();
}
