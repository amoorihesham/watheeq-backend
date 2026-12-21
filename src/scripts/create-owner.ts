import { createFirstOwner } from '../operators/commands/create-owner.ts';
import { parseOperatorInput } from '../operators/operator-input.ts';
import { loadConfig } from '../platform/config/config.ts';
import { createDb } from '../platform/db/db.ts';
import { clockFor } from '../platform/time/now.ts';

// An operator script builds the parts it needs itself. It prints the address it invited and
// nothing secret: the enrol link goes to the Owner's mailbox through the outbox, never to the shell.
const [email, name, ...extra] = process.argv.slice(2);
if (email === undefined || name === undefined || extra.length > 0) {
  console.error('Usage: pnpm operator:create-owner <email> <name>');
  process.exit(2);
}
const input = parseOperatorInput({ email, name });
if (!input.ok) {
  console.error(`The ${input.fields.join(' and ')} is not valid.`);
  process.exit(2);
}

const config = loadConfig();
const db = createDb(config);
try {
  const result = await createFirstOwner({ db, now: clockFor(config.WATHEEQ_NOW) }, input);
  if (result.created) {
    console.log(`Invited ${input.email} as the first Owner; the enrol link is in the email queue.`);
  } else if (result.reason === 'owner_exists') {
    console.error('An Owner already exists; no account was created.');
    process.exitCode = 1;
  } else {
    console.error(`An operator with the email ${input.email} already exists; nothing changed.`);
    process.exitCode = 1;
  }
} finally {
  await db.destroy();
}
