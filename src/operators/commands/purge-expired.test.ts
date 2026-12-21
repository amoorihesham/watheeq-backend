import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { addActiveOperator } from '../../../test/support/operators.ts';
import { hashToken } from '../../auth/verification-token.ts';
import { OPERATOR_ABSOLUTE_MS, OPERATOR_IDLE_MS } from '../core/session-expiry.ts';
import { purgeOperatorSessions } from './purge-expired.ts';

const t = useTestDeps({ now: () => DEMO_INSTANT });
const ago = (ms: number) => new Date(DEMO_INSTANT.getTime() - ms);

describe('purgeOperatorSessions', () => {
  it('removes sessions past the idle or the total limit and keeps live ones', async () => {
    const { operatorId } = await addActiveOperator(t.deps, { at: ago(OPERATOR_ABSOLUTE_MS * 2) });
    const cases = [
      { name: 'idle', created: ago(60_000 * 60), seen: ago(OPERATOR_IDLE_MS), gone: true },
      { name: 'total', created: ago(OPERATOR_ABSOLUTE_MS), seen: ago(1_000), gone: true },
      {
        name: 'live',
        created: ago(OPERATOR_ABSOLUTE_MS - 1),
        seen: ago(OPERATOR_IDLE_MS - 1),
        gone: false,
      },
    ];
    for (const c of cases) {
      await t.deps.db
        .insertInto('operator_sessions')
        .values({
          id_hash: hashToken(`purge-test-${c.name}`),
          operator_id: operatorId,
          created_at: c.created,
          last_seen_at: c.seen,
        })
        .execute();
    }

    expect(await purgeOperatorSessions(t.deps)).toBeGreaterThanOrEqual(2);

    const left = await t.deps.db
      .selectFrom('operator_sessions')
      .select('id_hash')
      .where('operator_id', '=', operatorId)
      .execute();
    expect(left.map((r) => r.id_hash.toString('hex'))).toEqual([
      hashToken('purge-test-live').toString('hex'),
    ]);
  });
});
