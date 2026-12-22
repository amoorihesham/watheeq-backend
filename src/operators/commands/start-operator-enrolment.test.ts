import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import {
  addOperatorWithLink,
  clearOperators,
  operatorSnapshot,
  secretOfUri,
} from '../../../test/support/operators.ts';
import { Refusal } from '../../core/refusal.ts';
import { open } from '../../platform/crypto/seal.ts';
import { startOperatorEnrolment } from './start-operator-enrolment.ts';

let current = DEMO_INSTANT;
const t = useTestDeps({ now: () => current });

beforeEach(async () => {
  current = DEMO_INSTANT;
  await clearOperators(t.ownerUrl);
});

const snapshot = () => operatorSnapshot(t.deps.db);

async function start(token: string) {
  const reply = await startOperatorEnrolment(t.deps, { token });
  return { ...reply, secret: secretOfUri(reply.otpauthUri) };
}

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Refusal)) throw new Error(`expected a Refusal, got ${String(error)}`);
  return error;
}

describe('startOperatorEnrolment', () => {
  it('returns the purpose, the email, and a URI whose secret is held sealed on the link', async () => {
    const { token, email } = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
    });
    const first = await start(token);
    expect(first).toMatchObject({ purpose: 'enrol', email });
    expect(first.otpauthUri).toMatch(/^otpauth:\/\/totp\/Watheeq:/);

    const held = await t.deps.db
      .selectFrom('operator_links')
      .select('pending_secret')
      .executeTakeFirstOrThrow();
    expect(held.pending_secret).not.toContain(first.secret);
    expect(open(held.pending_secret ?? '', t.deps.config.OPERATOR_SECRET_KEY)).toBe(first.secret);

    const second = await start(token);
    expect(second.secret).not.toBe(first.secret);
  });

  it('answers token_invalid for an unknown, expired, or deactivated operator link, and writes nothing', async () => {
    const live = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });
    const relinkOfDeactivated = await addOperatorWithLink(t.deps.db, {
      purpose: 'relink',
      at: DEMO_INSTANT,
      status: 'deactivated',
    });
    const enrolOfDeactivated = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
      status: 'deactivated',
    });
    const before = await snapshot();

    for (const token of ['unknown', relinkOfDeactivated.token, enrolOfDeactivated.token]) {
      expect(await refusal(start(token))).toMatchObject({ code: 'token_invalid' });
    }
    current = new Date(DEMO_INSTANT.getTime() + 7 * 24 * 3_600_000 + 1);
    expect(await refusal(start(live.token))).toMatchObject({ code: 'token_invalid' });
    expect(await snapshot()).toBe(before);
  });
});
