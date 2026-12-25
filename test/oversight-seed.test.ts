import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { fixedNow } from '../src/platform/time/now.ts';
import { useTestDeps } from './support/deps.ts';
import {
  EXPECTED_OVERSIGHT,
  OVERSIGHT_NOW,
  OVERSIGHT_PERIOD,
  type SeedKey,
  seedOversight,
} from './support/oversight-seed.ts';
import { TEST_PASSWORD } from './support/tenant.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let seed: Awaited<ReturnType<typeof seedOversight>>;
let cookie: string;

beforeAll(async () => {
  seed = await seedOversight(t.deps);
  // The routes read the same clock the figures are for.
  app = buildApp({ ...t.deps, now: fixedNow(seed.now) });
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: seed.tenant.gc.email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  cookie = `${login.cookies[0]?.name}=${login.cookies[0]?.value}`;
}, 30_000);
afterAll(() => app.close());

const period = `from=${OVERSIGHT_PERIOD.from}&to=${OVERSIGHT_PERIOD.to}`;
const oversight = async (query: string) => {
  const res = await app.inject({
    method: 'GET',
    url: `/api/oversight?${query}`,
    headers: { cookie },
  });
  expect(res.statusCode).toBe(200);
  return res.json();
};

/** Every page of a queue, with a page size of 2 so the cursor is walked. */
async function queue(name: string) {
  const items: { id: string; clock: { status: string } | null }[] = [];
  let cursor: string | undefined;
  do {
    const res = await app.inject({
      method: 'GET',
      url: `/api/requests?queue=${name}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const page = res.json();
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return items;
}

const idsOf = (keys: readonly SeedKey[]) => keys.map((key) => seed.ids[key]).sort();

describe('the 20-request oversight seed', () => {
  it('reads the clock where the table says', () => {
    expect(seed.now).toEqual(OVERSIGHT_NOW);
    expect(Object.keys(seed.ids)).toHaveLength(15);
    expect(seed.otherIds).toHaveLength(5);
  });

  it('answers the counts, the logged figures, and the workload of the table', async () => {
    const body = await oversight(`${period}&bucket=week`);

    expect(body.counts).toEqual(EXPECTED_OVERSIGHT.counts);
    expect(body.loggedOnBehalf).toEqual(EXPECTED_OVERSIGHT.loggedOnBehalf);
    const handlers = { one: seed.tenant.handlerOne.id, two: seed.tenant.handlerTwo.id };
    expect(
      body.workload.map(({ handler, ...figures }: { handler: { id: string } }) => ({
        handler: handler.id,
        ...figures,
      })),
    ).toEqual(
      EXPECTED_OVERSIGHT.workload.map(({ handler, ...figures }) => ({
        handler: handlers[handler],
        ...figures,
      })),
    );
  });

  it('answers time to accept by week, with an even bucket, an odd one, and an empty one', async () => {
    const body = await oversight(`${period}&bucket=week`);

    expect(body.timeToAccept).toEqual(EXPECTED_OVERSIGHT.timeToAcceptByWeek);
  });

  it('answers time to accept by month', async () => {
    const body = await oversight(`${period}&bucket=month`);

    expect(body.timeToAccept).toEqual(EXPECTED_OVERSIGHT.timeToAcceptByMonth);
  });

  it.each(Object.keys(EXPECTED_OVERSIGHT.queues) as (keyof typeof EXPECTED_OVERSIGHT.queues)[])(
    'lists the %s queue as the table says, across every page',
    async (name) => {
      const listed = await queue(name);

      expect(listed.map((item) => item.id).sort()).toEqual(idsOf(EXPECTED_OVERSIGHT.queues[name]));
    },
  );

  it('makes each live count the length of the queue behind it', async () => {
    const { counts } = await oversight(`${period}&bucket=week`);

    expect(counts.waitingTriage).toBe((await queue('triage')).length);
    expect(counts.triageOverdue).toBe(
      (await queue('triage')).filter((item) => item.clock?.status === 'overdue').length,
    );
    expect(counts.open).toBe((await queue('open')).length);
    expect(counts.atRisk).toBe((await queue('at_risk')).length);
    expect(counts.overdue).toBe((await queue('overdue')).length);
    expect(counts.pausedOnRequester).toBe((await queue('paused_requester')).length);
    expect(counts.pausedOnCourt).toBe((await queue('paused_court')).length);
    expect(counts.closedCompleted + counts.closedWithdrawn).toBe((await queue('closed')).length);
  });

  it("holds none of the other tenant's requests in any queue", async () => {
    const names = Object.keys(EXPECTED_OVERSIGHT.queues);
    const everyId = (await Promise.all(names.map(queue))).flat().map((item) => item.id);

    for (const id of seed.otherIds) expect(everyId).not.toContain(id);
  });
});
