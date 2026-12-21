import { sql } from 'kysely';
import type { Db } from '../../src/platform/db/db.ts';

/**
 * Empties every operator table, for tests that need to start with no operators (the first-Owner
 * script) or that share one database between cases. `operator_events` is append-only, so the
 * delete lifts its trigger for this one transaction; no production code does this, and the
 * trigger is back on before the transaction ends.
 */
export async function clearOperators(db: Db) {
  await db.transaction().execute(async (tx) => {
    await sql`ALTER TABLE operator_events DISABLE TRIGGER operator_events_append_only`.execute(tx);
    await tx.deleteFrom('operator_events').execute();
    await sql`ALTER TABLE operator_events ENABLE TRIGGER operator_events_append_only`.execute(tx);
    await tx.deleteFrom('operator_outbox_emails').execute();
    await tx.deleteFrom('operator_sessions').execute();
    await tx.deleteFrom('operator_links').execute();
    await tx.deleteFrom('operator_login_failures').execute();
    await tx.deleteFrom('operators').execute();
  });
}
