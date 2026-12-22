import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { newToken } from '../../src/auth/verification-token.ts';
import type { Deps } from '../../src/deps.ts';
import { OPERATOR_LINK_LIFETIME_MS } from '../../src/operators/core/link-lifetime.ts';
import { codeAt, newSecret, stepAt } from '../../src/operators/core/totp.ts';
import {
  insertOperatorLink,
  markOperatorDeactivated,
  setOperatorRole,
} from '../../src/operators/queries.ts';
import { hmacSha1, randomSecretBytes } from '../../src/platform/crypto/hmac.ts';
import { seal } from '../../src/platform/crypto/seal.ts';
import { createDb, type Db } from '../../src/platform/db/db.ts';
import { blockedOrSettled, heldOpen } from './lock-waiters.ts';
import { testPasswordHashOf } from './tenant.ts';

/**
 * Empties every operator table, for tests that need to start with no operators (the first-Owner
 * script) or that share one database between cases. `operator_events` is append-only, so the
 * delete lifts its trigger for this one transaction; no production code does this, and the
 * trigger is back on before the transaction ends.
 * Takes the owner's URL (`useTestDeps().ownerUrl`): only the table owner can lift a trigger, and
 * the app's `watheeq_app` member, which the tests otherwise run as, cannot.
 */
export async function clearOperators(ownerUrl: string) {
  const db = createDb({ DATABASE_URL: ownerUrl });
  try {
    await clearOperatorsAs(db);
  } finally {
    await db.destroy();
  }
}

async function clearOperatorsAs(db: Db) {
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

/**
 * An operator holding one live link, and the token that opens it. `enrol` makes an `invited`
 * operator with no credentials; `relink` an `active` one with TEST_PASSWORD and no authenticator
 * (the state after an Owner's reset). Expiry follows the product's lifetimes from `at`.
 */
export async function addOperatorWithLink(
  db: Db,
  options: {
    purpose: 'enrol' | 'relink';
    at: Date;
    email?: string;
    status?: 'invited' | 'active' | 'deactivated';
  },
) {
  const { purpose, at } = options;
  const email = options.email ?? `op-${randomUUID()}@watheeq.sa`;
  const status = options.status ?? (purpose === 'enrol' ? 'invited' : 'active');
  const { token, hash } = newToken();
  const operator = await db
    .insertInto('operators')
    .values({
      email,
      name: 'Reem',
      role: 'support',
      status,
      password_hash: status === 'invited' ? null : await testPasswordHashOf(),
      created_at: at,
      deactivated_at: status === 'deactivated' ? at : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  // Deactivation deletes the operator's links, so a deactivated operator's link is the case where
  // that delete did not happen (a link that outlived it).
  await insertOperatorLink(db, {
    operatorId: operator.id,
    purpose,
    tokenHash: hash,
    expiresAt: new Date(at.getTime() + OPERATOR_LINK_LIFETIME_MS[purpose]),
    at,
  });
  return { operatorId: operator.id, email, token };
}

/** The base32 secret inside an `otpauth://` URI. */
export function secretOfUri(uri: string): string {
  const secret = new URL(uri).searchParams.get('secret');
  if (!secret) throw new Error('The URI holds no secret');
  return secret;
}

/** The code an authenticator holding `secret` shows at `at`, moved by `steps` 30-second steps. */
export function authenticatorCode(secret: string, at: Date, steps = 0): string {
  return codeAt(hmacSha1, secret, stepAt(at) + steps);
}

/**
 * An `active` operator who has finished enrolment: TEST_PASSWORD, a linked authenticator, and no
 * code used yet. Returns the base32 secret so a test can type the code the authenticator shows.
 */
export async function addActiveOperator(
  deps: Pick<Deps, 'db' | 'config'>,
  options: {
    at: Date;
    email?: string;
    role?: 'owner' | 'support' | 'billing';
  },
) {
  const email = options.email ?? `op-${randomUUID()}@watheeq.sa`;
  const secret = newSecret(randomSecretBytes());
  const operator = await deps.db
    .insertInto('operators')
    .values({
      email,
      name: 'Reem',
      role: options.role ?? 'support',
      status: 'active',
      password_hash: await testPasswordHashOf(),
      totp_secret: seal(secret, deps.config.OPERATOR_SECRET_KEY),
      created_at: options.at,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { operatorId: operator.id, email, secret };
}

/**
 * An `invited` Owner with a fixed ID that sorts after any generated one: a row a race test can
 * hold locked (an Owner command locks every Owner row in ID order, so it takes its target first
 * and waits here), and an actor ID for commands that write the event under it. It counts as no
 * active Owner.
 */
export const LAST_ID = 'ffffffff-ffff-7fff-bfff-ffffffffffff';
export async function addInvitedOwnerLast(db: Db, at: Date) {
  await db
    .insertInto('operators')
    .values({
      id: LAST_ID,
      email: 'parked-owner@watheeq.sa',
      name: 'Parked',
      role: 'owner',
      status: 'invited',
      created_at: at,
    })
    .execute();
  return LAST_ID;
}

/** Every operator-side row a refusal must leave as it was, and the audit rows it must not add. */
export async function operatorSnapshot(db: Db) {
  const rows = async (table: 'operators' | 'operator_links' | 'operator_sessions') =>
    db.selectFrom(table).selectAll().orderBy(sql`1`).execute();
  const count = async (table: 'operator_events' | 'audit_events' | 'operator_outbox_emails') =>
    Number(
      (await db.selectFrom(table).select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow())
        .n,
    );
  return JSON.stringify({
    operators: await rows('operators'),
    links: await rows('operator_links'),
    sessions: await rows('operator_sessions'),
    operatorEvents: await count('operator_events'),
    auditEvents: await count('audit_events'),
    outbox: await count('operator_outbox_emails'),
  });
}

/** How many failed operator sign-in attempts are counted now. */
export async function operatorFailureCount(db: Db) {
  const row = await db
    .selectFrom('operator_login_failures')
    .select(sql<number>`count(*)`.as('n'))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/**
 * Runs a command for a new active Owner whose row another transaction holds, changed but not yet
 * committed (deactivated, moved to Support, or moved to Billing), so the command certainly waits for the row. The
 * change then commits and the command finishes; returns what it threw (null if nothing) and
 * whether it was seen waiting. The caller creates every other operator before calling.
 */
export async function runWhileActorChanges(
  deps: Pick<Deps, 'db' | 'config'>,
  change: 'deactivated' | 'demoted' | 'moved_to_billing',
  at: Date,
  run: (actor: { operatorId: string; role: 'owner' }) => Promise<unknown>,
) {
  const { operatorId } = await addActiveOperator(deps, { at, role: 'owner' });
  const holder = await heldOpen(deps.db, (tx) =>
    change === 'deactivated'
      ? markOperatorDeactivated(tx, operatorId, at)
      : setOperatorRole(tx, operatorId, change === 'demoted' ? 'support' : 'billing'),
  );
  const running = run({ operatorId, role: 'owner' }).then(
    () => null,
    (error: unknown) => error,
  );
  const where = await blockedOrSettled(deps.db, 1, running);
  holder.release();
  await holder.done;
  return { where, error: await running };
}
