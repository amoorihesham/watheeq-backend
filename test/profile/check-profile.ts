/**
 * Checks the e2e test profile (compose.e2e.yaml) from outside, the way the frontend's suite uses
 * it: over HTTP on the published ports, with the frontend's Origin. CI runs it on every PR
 * (.github/workflows/check.yml, job e2e-profile), so a backend change that breaks what
 * docs/test-profile.md promises fails here first, not in the frontend's CI.
 *
 *   node test/profile/check-profile.ts before-restart   then restart the profile, then
 *   node test/profile/check-profile.ts after-restart
 *
 * The values below are the ones docs/test-profile.md documents; change both together.
 * Not a vitest file: it needs the profile running instead of the dev stack.
 */
import { randomUUID } from 'node:crypto';
import { SESSION_COOKIE } from '../../src/auth/session-cookie.ts';

const API = process.env.E2E_API_URL ?? 'http://127.0.0.1:3000';
const MAIL = process.env.E2E_MAIL_URL ?? 'http://127.0.0.1:58125';
const ORIGIN = process.env.E2E_APP_BASE_URL ?? 'http://localhost:5173';

const PASSWORD = '16734950TestUser!';
const GC = { email: 'gc@acme.sa', password: PASSWORD };
// Every seeded account as `GET /me` shows it at the start of a run. The GC is last, so the
// session left behind is the GC's.
const SEED = [
  { email: 'admin@acme.sa', name: 'Acme Admin', locale: 'ar' },
  { email: 'handler1@acme.sa', name: 'Acme Handler 1', locale: 'ar' },
  { email: 'handler2@acme.sa', name: 'Acme Handler 2', locale: 'ar' },
  { email: GC.email, name: 'Acme GC', locale: 'ar' },
];
const TOKEN = '[A-Za-z0-9_-]{43}';
const PINNED_NOW = '2026-11-08T07:00:00.000Z'; // 2026-11-08 10:00 Riyadh, a working Sunday
// A normal legal_opinion submitted at the pinned instant: notice due Monday 09:00 Riyadh.
const NOTICE_DEADLINE = '2026-11-09T06:00:00.000Z';
const ACCOUNT_FAILURE_LIMIT = 5;

let cookie = '';

function check(condition: boolean, what: string, got?: unknown): void {
  if (!condition) {
    console.error(`FAIL ${what}${got === undefined ? '' : `, got ${JSON.stringify(got)}`}`);
    process.exit(1);
  }
  console.log(`ok   ${what}`);
}

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      origin: ORIGIN,
      cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const session = response.headers
    .getSetCookie()
    .find((line) => line.startsWith(`${SESSION_COOKIE}=`));
  if (session) cookie = session.split(';')[0] ?? '';
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text) };
}

const login = (password: string, email = GC.email) =>
  call('POST', '/auth/login', { email, password });

function submitRequest() {
  return call('POST', '/requests', {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Profile check',
    description: 'Checks the pinned clock through a real submission.',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  });
}

/**
 * The link in the newest email to `address`, waiting up to `ms` for the sweep to send it.
 * Sorts by `Created` itself: the profile does not promise Mailpit's result order.
 */
async function latestLink(address: string, ms: number): Promise<string | null> {
  const query = encodeURIComponent(`to:"${address}"`);
  for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
    const found = await (await fetch(`${MAIL}/api/v1/search?query=${query}`)).json();
    const messages: { ID: string; Created: string }[] = found.messages ?? [];
    const id = messages.toSorted((a, b) => Date.parse(b.Created) - Date.parse(a.Created))[0]?.ID;
    if (id) {
      const message = await (await fetch(`${MAIL}/api/v1/message/${id}`)).json();
      return (message.Text as string).match(/https?:\/\/\S+/)?.[0] ?? null;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

function checkLink(link: string | null, path: RegExp, what: string) {
  const escaped = ORIGIN.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  check(
    link !== null && new RegExp(`^${escaped}${path.source}$`).test(link),
    `${what} reaches the mail sink within 5 s, linking to the frontend`,
    link,
  );
}

async function beforeRestart() {
  const ids = new Map<string, string>();
  for (const account of SEED) {
    const signedIn = await login(PASSWORD, account.email);
    check(signedIn.status === 200, `${account.email} signs in`, signedIn.status);
    const { user } = (await call('GET', '/me')).body ?? {};
    check(
      user?.name === account.name && user?.locale === account.locale,
      `${account.email} is named "${account.name}" with locale ${account.locale}`,
      { name: user?.name, locale: user?.locale },
    );
    ids.set(account.email, user?.id);
  }
  const me = await call('GET', '/me');
  check(me.body?.roles?.includes('gc'), 'the GC has the gc role', me.body?.roles);

  const types = await call('GET', '/service-types');
  check(
    types.body?.items?.some((type: { attachmentRequired: boolean }) => type.attachmentRequired),
    'a service type requires an attachment',
  );

  const submitted = await submitRequest();
  check(submitted.status === 201, 'the GC submits a request', submitted.status);
  check(
    submitted.body.submittedAt === PINNED_NOW,
    'the clock is pinned',
    submitted.body.submittedAt,
  );
  check(
    submitted.body.clock?.deadlineAt === NOTICE_DEADLINE,
    'the notice deadline is the documented one',
    submitted.body.clock?.deadlineAt,
  );

  const address = `e2e-${randomUUID()}@acme.sa`;
  const signedUp = await call('POST', '/auth/signup', {
    email: address,
    name: 'E2E',
    locale: 'en',
  });
  check(signedUp.status === 202, 'sign-up on the registered domain is accepted', signedUp.status);
  checkLink(
    await latestLink(address, 5_000),
    new RegExp(`/verify-email\\?token=${TOKEN}`),
    'the verification email',
  );

  const resetAsked = await call('POST', '/auth/password-reset/request', {
    email: 'handler2@acme.sa',
  });
  check(resetAsked.status === 202, 'a seeded handler asks for a password reset', resetAsked.status);
  checkLink(
    await latestLink('handler2@acme.sa', 5_000),
    new RegExp(`/reset-password\\?token=${TOKEN}`),
    'the password reset email',
  );

  const signedUpAgain = await call('POST', '/auth/signup', {
    email: 'admin@acme.sa',
    name: 'E2E',
    locale: 'en',
  });
  check(
    signedUpAgain.status === 202,
    'sign-up on a taken address is accepted',
    signedUpAgain.status,
  );
  checkLink(await latestLink('admin@acme.sa', 5_000), /\/login/, 'the account-exists email');

  const accepted = await call('POST', `/requests/${submitted.body.id}/accept`, {
    handlerId: ids.get('handler1@acme.sa'),
  });
  check(accepted.status === 200, 'the GC accepts the request for a handler', accepted.status);
  checkLink(
    await latestLink(GC.email, 5_000),
    new RegExp(`/requests/${submitted.body.id}`),
    'the request-accepted email',
  );

  // Set up the restart check: lock the GC out, which only a fresh database undoes.
  for (let attempt = 0; attempt < ACCOUNT_FAILURE_LIMIT; attempt++) await login('wrong password');
  const locked = await login(GC.password);
  check(locked.status === 429, 'failed logins lock the GC out', locked.status);
}

async function afterRestart() {
  const signedIn = await login(GC.password);
  check(signedIn.status === 200, 'after a restart the lockout is gone', signedIn.status);
  const submitted = await submitRequest();
  check(
    submitted.body?.reference === '2026-0001',
    'after a restart the first request is 2026-0001 again',
    submitted.body?.reference,
  );
}

const step = process.argv[2];
if (step === 'before-restart') await beforeRestart();
else if (step === 'after-restart') await afterRestart();
else {
  console.error('usage: node test/profile/check-profile.ts before-restart|after-restart');
  process.exit(2);
}
