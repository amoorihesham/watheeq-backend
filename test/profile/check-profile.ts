/**
 * Checks the e2e test profile (compose.e2e.yaml) from outside, the way the frontend's suite uses
 * it: over HTTP on the published ports, with the frontend's Origin. CI runs it on every PR
 * (.github/workflows/check.yml, job e2e-profile), so a backend change that breaks what
 * docs/test-profile.md promises fails here first, not in the frontend's CI.
 *
 *   node test/profile/check-profile.ts before-restart   then restart the profile, then
 *   node test/profile/check-profile.ts after-restart    then, on the same run,
 *   node test/profile/check-profile.ts clock-move       then restart and run after-restart again
 *
 * The values below are the ones docs/test-profile.md documents; change both together.
 * Not a vitest file: it needs the profile running instead of the dev stack.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual, promisify } from 'node:util';
import { SESSION_COOKIE } from '../../src/auth/session-cookie.ts';

const API = process.env.E2E_API_URL ?? 'http://localhost:3000';
const MAIL = process.env.E2E_MAIL_URL ?? 'http://127.0.0.1:58125';
const ORIGIN = process.env.E2E_APP_BASE_URL ?? 'http://localhost:5173';
/** Where download links point. `||`, because compose also reads an empty E2E_S3_PORT as unset. */
const STORAGE_ORIGIN = `http://127.0.0.1:${process.env.E2E_S3_PORT || '58433'}`;

const PASSWORD = '16734950TestUser!';
const IT = { email: 'it@acme.sa', password: PASSWORD };
const GC = { email: 'gc@acme.sa', password: PASSWORD };
// docs/test-profile.md "Seed": the section "Commercial" has this manager and this handler.
const MANAGER = { email: 'manager@acme.sa', password: PASSWORD };
const COMMERCIAL = { email: 'commercial@acme.sa', password: PASSWORD };
// docs/test-profile.md "Seed": the two disposable accounts for lifecycle tests. The leaver
// handles one open request; the former is deactivated at the start of a run.
const LEAVER = { email: 'leaver@acme.sa', password: PASSWORD };
const FORMER = { email: 'former@acme.sa', password: PASSWORD };
const ROSTER_SIZE = 9;
/** Every call that leaves the process fails when it passes this. */
const FETCH_TIMEOUT_MS = 10_000;
/** A move recreates one container and waits for its healthcheck: about 4 seconds locally. */
const MOVE_TIMEOUT_MS = 60_000;
// Every seeded account as `GET /me` shows it at the start of a run. The GC is last, so the
// session left behind is the GC's.
const SEED = [
  { email: 'admin@acme.sa', name: 'Acme Admin', locale: 'ar' },
  { email: IT.email, name: 'Acme IT', locale: 'ar' },
  { email: 'handler1@acme.sa', name: 'Acme Handler 1', locale: 'ar' },
  { email: 'handler2@acme.sa', name: 'Acme Handler 2', locale: 'ar' },
  { email: MANAGER.email, name: 'Acme Manager', locale: 'ar' },
  { email: COMMERCIAL.email, name: 'Acme Commercial', locale: 'ar' },
  { email: LEAVER.email, name: 'Acme Leaver', locale: 'ar' },
  { email: GC.email, name: 'Acme GC', locale: 'ar' },
];
// docs/test-profile.md "SLA deadlines": the seeded calendar and policies, as the endpoints show them.
const CALENDAR = {
  timezone: 'Asia/Riyadh',
  workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
  workingHours: { start: '08:00', end: '17:00' },
};
const SEEDED_DAYS_2026: unknown[] = [];
// The five days the seed's IT-Admin picks, each with one occurrence in 2027.
const yearlyDay = (
  builtIn: string,
  repeatYear: number,
  nameAr: string,
  nameEn: string,
  startDate: string,
  endDate: string,
  lengthDays: number,
) => ({
  kind: 'holiday',
  builtIn,
  nameAr,
  nameEn,
  startDate,
  lengthDays,
  repeats: 'yearly',
  hours: null,
  occurrences: [{ repeatYear, startDate, endDate, lengthDays, changed: false }],
});
const SEEDED_DAYS_2027 = [
  {
    ...yearlyDay('ramadan', 1448, 'رمضان', 'Ramadan', '2027-02-08', '2027-03-09', 30),
    kind: 'seasonal_hours',
    hours: { start: '10:00', end: '16:00' },
  },
  yearlyDay('founding_day', 2027, 'يوم التأسيس', 'Founding Day', '2027-02-22', '2027-02-22', 1),
  yearlyDay('eid_al_fitr', 1448, 'عيد الفطر', 'Eid al-Fitr', '2027-03-09', '2027-03-12', 4),
  yearlyDay('eid_al_adha', 1448, 'عيد الأضحى', 'Eid al-Adha', '2027-05-16', '2027-05-19', 4),
  yearlyDay('national_day', 2027, 'اليوم الوطني', 'National Day', '2027-09-23', '2027-09-23', 1),
];
const TOKEN = '[A-Za-z0-9_-]{43}';
const PINNED_NOW = '2026-11-08T07:00:00.000Z'; // 2026-11-08 10:00 Riyadh, a working Sunday
// A normal legal_opinion submitted at the pinned instant: notice due Monday 09:00 Riyadh.
const NOTICE_DEADLINE = '2026-11-09T06:00:00.000Z';
const ACCOUNT_FAILURE_LIMIT = 5;
// docs/test-profile.md "SLA deadlines": accepted at the pinned instant, by type and priority.
const SLA_DEADLINES = {
  contract_review: { normal: '2026-11-15T07:00:00.000Z', urgent: '2026-11-10T07:00:00.000Z' },
  draft_contract: { normal: '2026-11-17T07:00:00.000Z', urgent: '2026-11-11T07:00:00.000Z' },
  legal_opinion: { normal: '2026-11-22T07:00:00.000Z', urgent: '2026-11-12T07:00:00.000Z' },
  investigation: { normal: '2026-12-06T07:00:00.000Z', urgent: '2026-11-22T07:00:00.000Z' },
  litigation_case: { normal: '2026-11-29T07:00:00.000Z', urgent: '2026-11-15T07:00:00.000Z' },
} as const;

// docs/test-profile.md "SLA deadlines": working days as [normal, urgent] per service type.
const SLA_POLICIES = {
  contract_review: [5, 2],
  draft_contract: [7, 3],
  legal_opinion: [10, 4],
  investigation: [20, 10],
  litigation_case: [15, 5],
} as const;

// docs/test-profile.md "Moving the clock": the walk, and the deadline of each request before and
// after a pause from Monday 10:00 to Thursday 10:00 Riyadh, 3 working days.
const PAUSE_START = '2026-11-09T07:00:00.000Z';
const PAUSE_END = '2026-11-12T07:00:00.000Z';
const PAUSED_DEADLINES = {
  legal_opinion: { before: '2026-11-22T07:00:00.000Z', after: '2026-11-25T07:00:00.000Z' },
  litigation_case: { before: '2026-11-29T07:00:00.000Z', after: '2026-12-02T07:00:00.000Z' },
} as const;
/** One minute after the seeded request's deadline. */
const SEEDED_REQUEST_LATE = '2026-11-22T07:01:00.000Z';

let cookie = '';

function check(condition: boolean, what: string, got?: unknown): void {
  if (!condition) {
    console.error(`FAIL ${what}${got === undefined ? '' : `, got ${JSON.stringify(got)}`}`);
    process.exit(1);
  }
  console.log(`ok   ${what}`);
}

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${API}/api${path}`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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

function submitRequest(
  serviceType = 'legal_opinion',
  priority: 'normal' | 'urgent' = 'normal',
  attachmentIds: string[] = [],
) {
  return call('POST', '/requests', {
    serviceType,
    priority,
    urgentReason: priority === 'urgent' ? 'Profile check.' : null,
    subject: 'Profile check',
    description: 'Checks the pinned clock through a real submission.',
    attachmentIds,
    onBehalfOf: null,
    acceptNow: null,
  });
}

/** Uploads a one-page PDF, for the types that need an attachment. */
async function uploadPdf(content = '%PDF-1.4\n%%EOF\n', filename = 'check.pdf'): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'application/pdf' }), filename);
  const response = await fetch(`${API}/api/attachments`, {
    method: 'POST',
    headers: { origin: ORIGIN, cookie },
    body: form,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  check(response.status === 201, 'the GC uploads a PDF', response.status);
  return (await response.json()).id;
}

/** The GC logs a legal_opinion for `email`, who may have no account yet. */
function logOnBehalf(email: string, acceptNow: { handlerId: string | undefined } | null = null) {
  return call('POST', '/requests', {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Profile check',
    description: 'Checks the request_logged email through a real logging.',
    attachmentIds: [],
    onBehalfOf: { email, name: 'E2E Requester', channel: 'call' },
    acceptNow,
  });
}

/**
 * The `request_logged` email: a new address gets `/accept-invite?token=...`, and only the newest
 * link works; an account in any other status gets `/requests/<id>`. Also checks that a request
 * logged with acceptNow at the pinned instant gets the SLA table's deadline.
 */
async function checkRequestLogged(handlerId: string | undefined) {
  const address = `e2e-${randomUUID()}@acme.sa`;
  const invite = new RegExp(`/accept-invite\\?token=${TOKEN}`);

  const first = await logOnBehalf(address);
  check(first.status === 201, 'the GC logs a request for a new address', first.status);
  const second = await logOnBehalf(address, { handlerId });
  check(second.status === 201, 'the GC logs and accepts a second one for it', second.status);
  const detail = await call('GET', `/requests/${second.body?.id}`);
  check(
    detail.body?.clock?.kind === 'sla' &&
      detail.body?.clock?.deadlineAt === SLA_DEADLINES.legal_opinion.normal,
    `a request logged with acceptNow is due ${SLA_DEADLINES.legal_opinion.normal}`,
    detail.body?.clock,
  );

  const [newest, older] = await links(address, 5_000, 2);
  checkLink(newest ?? null, invite, 'the newest request-logged email');
  checkLink(older ?? null, invite, 'the older request-logged email');
  check(newest !== older, 'the two request-logged links differ');
  const tokenOf = (link: string | undefined) => new URL(link ?? '').searchParams.get('token');

  const body = { name: 'E2E Requester', password: 'a-long-passphrase-for-e2e', locale: 'en' };
  const stale = await call('POST', '/auth/accept-invite', { token: tokenOf(older), ...body });
  check(stale.status === 400, 'the older invite link no longer works', stale.status);
  const live = await call('POST', '/auth/accept-invite', { token: tokenOf(newest), ...body });
  check(live.status === 204, 'the newest invite link works', live.status);

  const third = await logOnBehalf(address);
  check(third.status === 201, 'the GC logs for the now active account', third.status);
  const all = await links(address, 5_000, 3);
  checkLink(
    all[0] ?? null,
    new RegExp(`/requests/${third.body?.id}`),
    'the request-logged email for an active account',
  );
}

/** Accepts one request of every type and priority and checks its documented SLA deadline. */
async function checkSlaDeadlines(handlerId: string | undefined) {
  for (const [serviceType, byPriority] of Object.entries(SLA_DEADLINES)) {
    for (const [priority, deadline] of Object.entries(byPriority)) {
      // contract_review needs a file (attachmentRequired), and a file links to one request only.
      const files = serviceType === 'contract_review' ? [await uploadPdf()] : [];
      const submitted = await submitRequest(serviceType, priority as 'normal' | 'urgent', files);
      check(
        submitted.status === 201,
        `the GC submits ${priority} ${serviceType}`,
        submitted.status,
      );
      const accepted = await call('POST', `/requests/${submitted.body.id}/accept`, { handlerId });
      check(
        accepted.body?.clock?.kind === 'sla' && accepted.body?.clock?.deadlineAt === deadline,
        `${priority} ${serviceType} accepted now is due ${deadline}`,
        accepted.body?.clock,
      );
    }
  }
}

/**
 * A download from outside the compose network: the GC (signed in) uploads a PDF with an Arabic
 * name, submits it, and opens the link the way a browser does, with no session cookie. The upload
 * goes through the API, so it also shows that the API still reaches storage inside the network.
 */
async function checkDownload() {
  const filename = 'عقد توريد.pdf';
  // The random line makes the bytes this upload's own, and the Arabic one is more than ASCII.
  const content = `%PDF-1.4\n% عقد توريد ${randomUUID()}\n%%EOF\n`;
  const id = await uploadPdf(content, filename);
  const submitted = await submitRequest('contract_review', 'normal', [id]);
  check(
    submitted.status === 201,
    'the GC submits a contract_review with an Arabic-named PDF',
    submitted.status,
  );

  const link = await call('GET', `/attachments/${id}/download-link`);
  check(link.status === 200, 'the GC gets a download link', link.status);
  const url: string = link.body?.url ?? '';
  check(
    URL.canParse(url) && new URL(url).origin === STORAGE_ORIGIN,
    `the download link points at ${STORAGE_ORIGIN}`,
    url,
  );
  // docs/test-profile.md "Attachments": expiresAt follows the pinned clock, the link lives 5 minutes.
  check(
    link.body?.expiresAt === '2026-11-08T07:05:00.000Z',
    'expiresAt is 5 minutes after the pinned instant',
    link.body?.expiresAt,
  );
  const lifetime = new URL(url).searchParams.get('X-Amz-Expires');
  check(lifetime === '300', 'the download link is signed for 5 minutes', lifetime);

  // `fetch` keeps no cookies, and none is passed: the link alone is the permission.
  const file = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    .then(async (response) => ({
      status: response.status,
      disposition: response.headers.get('content-disposition') ?? '',
      bytes: Buffer.from(await response.arrayBuffer()),
    }))
    .catch((error: Error) => ({ error: `${error.message}: ${error.cause ?? 'no cause'}` }));
  if ('error' in file) {
    check(false, 'the download link opens from the host', file.error);
    return;
  }
  check(file.status === 200, 'the download link answers 200 with no cookie', {
    status: file.status,
    body: file.bytes.toString().slice(0, 300),
  });
  check(
    file.bytes.equals(Buffer.from(content)),
    `the download is exactly the uploaded bytes, ${JSON.stringify(content)}`,
    file.bytes.toString().slice(0, 300),
  );
  check(
    /^attachment(;|$)/.test(file.disposition),
    'the download has Content-Disposition attachment',
    file.disposition,
  );
  // URLSearchParams decodes %XX as UTF-8 and never throws; a literal `+` is not a space here.
  const encoded = file.disposition.match(/; *filename\*=UTF-8''([^;]+)/)?.[1] ?? '';
  const decoded = new URLSearchParams(`name=${encoded.replaceAll('+', '%2B')}`).get('name');
  check(
    decoded === filename,
    `the download's filename* decodes to the original name, ${filename}`,
    { decoded, header: file.disposition },
  );
}

/**
 * The links in the emails to `address`, newest first, waiting up to `ms` for the sweep to send
 * `count` of them. Sorts by `Created` itself: the profile does not promise Mailpit's result order.
 */
async function links(address: string, ms: number, count = 1): Promise<string[]> {
  const query = encodeURIComponent(`to:"${address}"`);
  let found: string[] = [];
  for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
    const result = await (
      await fetch(`${MAIL}/api/v1/search?query=${query}`, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
    ).json();
    const messages: { ID: string; Created: string }[] = result.messages ?? [];
    if (messages.length >= count) {
      const newestFirst = messages.toSorted(
        (a, b) => Date.parse(b.Created) - Date.parse(a.Created),
      );
      found = [];
      for (const { ID } of newestFirst) {
        const message = await (
          await fetch(`${MAIL}/api/v1/message/${ID}`, {
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          })
        ).json();
        found.push((message.Text as string).match(/https?:\/\/\S+/)?.[0] ?? '');
      }
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return found;
}

/** The link in the newest email to `address`, or null if none arrives within `ms`. */
async function latestLink(address: string, ms: number): Promise<string | null> {
  return (await links(address, ms))[0] ?? null;
}

function checkLink(link: string | null, path: RegExp, what: string) {
  const escaped = ORIGIN.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  check(
    link !== null && new RegExp(`^${escaped}${path.source}$`).test(link),
    `${what} reaches the mail sink within 5 s, linking to the frontend`,
    link,
  );
}

/**
 * The IT-Admin holds `org.manage` and reads the calendar, its days, and the suggestions, which match
 * the page (no day off in 2026, all five in 2027, nothing left to pick). The SLA policies need
 * `team.manage` or `request.triage`, which the IT-Admin lacks, so it gets 403 and the GC reads those.
 */
async function checkCalendar() {
  const signedIn = await login(IT.password, IT.email);
  check(signedIn.status === 200, `${IT.email} signs in`, signedIn.status);
  const me = await call('GET', '/me');
  check(
    me.body?.permissions?.includes('org.manage'),
    'the IT-Admin has org.manage',
    me.body?.permissions,
  );
  const calendar = await call('GET', '/calendar');
  check(
    JSON.stringify(calendar.body) === JSON.stringify(CALENDAR),
    'GET /calendar is the documented working week',
    calendar.body,
  );
  // A closure of more than a year is accepted (FR-1.15). It is deleted at once, so the lists below
  // show the seeded calendar again and nothing else in a run meets it.
  const long = await call('POST', '/calendar/days', {
    kind: 'holiday',
    nameAr: 'إجازة طويلة',
    nameEn: 'Long holiday',
    startDate: '2026-11-15',
    lengthDays: 366,
    repeats: 'once',
    hours: null,
  });
  check(long.status === 201, 'a holiday of 366 days is accepted', {
    status: long.status,
    body: long.body,
  });
  const removed = await call('DELETE', `/calendar/days/${long.body?.id}`);
  check(removed.status === 204, 'and is deleted again', removed.status);
  // The seed picked the five on 2026-11-08, so the first is Ramadan 2027: the list of the pinned
  // year is empty. A leftover holiday from an earlier test would show here.
  // Every key but the ID is compared, since the ID is new on each start.
  for (const [year, seeded, what] of [
    [2026, SEEDED_DAYS_2026, 'lists no day off'],
    [2027, SEEDED_DAYS_2027, 'lists the five picked days'],
  ] as const) {
    const days = await call('GET', `/calendar/days?year=${year}`);
    const shown = (days.body?.items ?? []).map(({ id: _, ...rest }: { id: string }) => rest);
    check(
      days.status === 200 && isDeepStrictEqual(shown, seeded),
      `GET /calendar/days?year=${year} ${what}`,
      days.body,
    );
  }
  const suggestions = await call('GET', '/calendar/suggestions');
  check(
    suggestions.status === 200 && isDeepStrictEqual(suggestions.body?.items, []),
    'GET /calendar/suggestions is empty',
    suggestions.body,
  );
  const policies = await call('GET', '/sla-policies');
  check(policies.status === 403, 'the IT-Admin gets 403 on GET /sla-policies', policies.status);
}

/** The GC (signed in) reads the SLA policies, which match the page, as the deadlines follow from. */
async function checkPolicies() {
  const policies = await call('GET', '/sla-policies');
  const items: { serviceType: string; priority: string }[] = policies.body?.items ?? [];
  check(
    items.length === 10 &&
      Object.entries(SLA_POLICIES).every(([type, [normal, urgent]]) =>
        [
          ['normal', normal],
          ['urgent', urgent],
        ].every(([priority, days]) => {
          const row = items.find((p) => p.serviceType === type && p.priority === priority) as
            | { slaWorkingDays: number; noticeWorkingHours: number }
            | undefined;
          return (
            row?.slaWorkingDays === days &&
            row?.noticeWorkingHours === (priority === 'normal' ? 8 : 2)
          );
        }),
      ),
    'GET /sla-policies is the documented table',
    items,
  );
}

/**
 * The section "Commercial": its manager and its handler both carry its `sectionId`, the two
 * original handlers carry none, the manager has `oversight.section` and sees the section view,
 * and the section list shows the one section to the manager.
 */
async function checkSection(sectionIds: Map<string, string | null>) {
  const sectionId = sectionIds.get(MANAGER.email);
  check(typeof sectionId === 'string', 'the section manager is in a section', sectionId);
  check(
    sectionIds.get(COMMERCIAL.email) === sectionId,
    'commercial@acme.sa is in the same section',
    sectionIds.get(COMMERCIAL.email),
  );
  for (const email of ['handler1@acme.sa', 'handler2@acme.sa', GC.email]) {
    check(sectionIds.get(email) === null, `${email} is in no section`, sectionIds.get(email));
  }

  const signedIn = await login(MANAGER.password, MANAGER.email);
  check(signedIn.status === 200, `${MANAGER.email} signs in`, signedIn.status);
  const me = await call('GET', '/me');
  check(
    me.body?.roles?.includes('section_manager') &&
      me.body?.permissions?.includes('oversight.section'),
    'the section manager has oversight.section',
    { roles: me.body?.roles, permissions: me.body?.permissions },
  );
  const oversight = await call('GET', '/oversight');
  check(
    oversight.status === 200 &&
      oversight.body?.scope === 'section' &&
      oversight.body?.sectionId === sectionId,
    'GET /oversight is the section view of Commercial',
    {
      status: oversight.status,
      scope: oversight.body?.scope,
      sectionId: oversight.body?.sectionId,
    },
  );
  const sections = await call('GET', '/sections');
  check(
    sections.status === 200 &&
      sections.body?.items?.length === 1 &&
      sections.body.items[0].id === sectionId &&
      sections.body.items[0].name === 'Commercial',
    'GET /sections shows the manager only Commercial',
    sections.body,
  );
}

/**
 * The link of the email to `address` whose path is exactly `path`, waiting up to `ms` for the
 * sweep to send it (one look when `ms` is 0); null when none arrives. Matches by path, never by position in the results.
 */
async function linkWithPath(address: string, path: string, ms: number): Promise<string | null> {
  const query = encodeURIComponent(`to:"${address}"`);
  const deadline = Date.now() + ms;
  do {
    const result = await (
      await fetch(`${MAIL}/api/v1/search?query=${query}`, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
    ).json();
    for (const { ID } of (result.messages ?? []) as { ID: string }[]) {
      const message = await (
        await fetch(`${MAIL}/api/v1/message/${ID}`, {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
      ).json();
      const link = (message.Text as string).match(/https?:\/\/\S+/)?.[0];
      if (link !== undefined && new URL(link).pathname === path) return link;
    }
    if (Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  return null;
}

/**
 * The roster through `GET /users` as the GC reads it at the start of a run: nine people, six in
 * the handler picker, and each person's `sectionId` (the one section's ID for the manager and
 * Commercial's handler, null for everyone else). `sectionIds` is what `GET /me` showed per person.
 */
async function checkRoster(sectionIds: Map<string, string | null>) {
  const all = await call('GET', '/users');
  const items: { email: string; sectionId: string | null }[] = all.body?.items ?? [];
  check(
    all.status === 200 && items.length === ROSTER_SIZE,
    `GET /users lists ${ROSTER_SIZE} people at the start of a run`,
    items.map((u) => u.email),
  );
  const sectionOf = (email: string) => items.find((u) => u.email === email)?.sectionId;
  const commercialId = sectionIds.get(MANAGER.email);
  check(typeof commercialId === 'string', 'the section ID is known from GET /me', commercialId);
  for (const email of [MANAGER.email, COMMERCIAL.email]) {
    check(
      sectionOf(email) === commercialId,
      `GET /users shows ${email} in Commercial`,
      sectionOf(email),
    );
  }
  for (const email of [
    'admin@acme.sa',
    IT.email,
    GC.email,
    'handler1@acme.sa',
    'handler2@acme.sa',
    LEAVER.email,
    FORMER.email,
  ]) {
    check(sectionOf(email) === null, `GET /users shows ${email} in no section`, sectionOf(email));
  }

  const former = items.find((u) => u.email === FORMER.email) as { status?: string } | undefined;
  check(former?.status === 'deactivated', `${FORMER.email} is deactivated`, former?.status);

  const picker = await call('GET', '/users?assignable=true');
  const pickable: string[] = (picker.body?.items ?? []).map((u: { email: string }) => u.email);
  const expected = [
    'handler1@acme.sa',
    'handler2@acme.sa',
    COMMERCIAL.email,
    MANAGER.email,
    GC.email,
    LEAVER.email,
  ];
  check(
    picker.status === 200 &&
      pickable.length === expected.length &&
      expected.every((email) => pickable.includes(email)),
    'the handler picker lists the handlers, Commercial, the manager, the leaver, and the GC, not the former',
    pickable,
  );
}

/** The former cannot sign in; the leaver handles exactly one open request, seeded before the run. */
async function checkLeaverAndFormer() {
  const refused = await login(FORMER.password, FORMER.email);
  check(
    refused.status === 401 && refused.body?.code === 'invalid_credentials',
    `${FORMER.email} cannot sign in`,
    refused.body,
  );
  const signedIn = await login(LEAVER.password, LEAVER.email);
  check(signedIn.status === 200, `${LEAVER.email} signs in`, signedIn.status);
  const list = await call('GET', '/requests');
  const items: { reference: string; state: string }[] = list.body?.items ?? [];
  check(
    list.status === 200 &&
      items.length === 1 &&
      items[0]?.reference === '2026-0001' &&
      items[0]?.state === 'open',
    `${LEAVER.email} handles one open request, 2026-0001`,
    items,
  );
}

/**
 * The three emails of the lifecycle (phase 9), matched by path. The Tenant-Admin appoints the
 * leaver GC, which changes the shared tenant for the rest of the run, so it comes last. The GC
 * first gives the unsectioned request in Approval to a new requester (`requester_changed`);
 * the appointment then tells the old GC (`gc_replaced`) and the new one (`approval_inherited`).
 */
async function checkLifecycleEmails(ids: Map<string, string>, approvalRequestId: string) {
  const signedInGc = await login(GC.password);
  check(signedInGc.status === 200, `${GC.email} signs in`, signedInGc.status);
  // A fresh address makes a prepared account, so no seeded account is touched and the email
  // carries the invite link.
  const newRequester = `e2e-${randomUUID()}@acme.sa`;
  const changed = await call('POST', `/requests/${approvalRequestId}/change-requester`, {
    email: newRequester,
    name: 'E2E Requester',
  });
  check(changed.status === 200, 'the GC moves a request to a new requester', changed.status);
  checkLink(
    await linkWithPath(newRequester, '/accept-invite', 5_000),
    new RegExp(`/accept-invite\\?token=${TOKEN}`),
    'the requester-changed email, with the invite link of a prepared account',
  );

  const admin = await login(PASSWORD, 'admin@acme.sa');
  check(admin.status === 200, 'admin@acme.sa signs in', admin.status);
  const appointed = await call('POST', '/gc-appointment', { userId: ids.get(LEAVER.email) });
  check(appointed.status === 200, `the Tenant-Admin appoints ${LEAVER.email} GC`, appointed.status);
  checkLink(
    await linkWithPath(GC.email, '/requests', 5_000),
    /\/requests/,
    'the GC-replaced email to the old GC',
  );
  checkLink(
    await linkWithPath(LEAVER.email, `/requests/${approvalRequestId}`, 5_000),
    new RegExp(`/requests/${approvalRequestId}`),
    'the approval-inherited email to the new GC',
  );
}

/**
 * `approval_requested` goes to the stamped section's manager, and to the GC when the request has no
 * section. The GC logs one request with acceptNow for `commercial@acme.sa` and one for
 * `handler1@acme.sa`; each handler moves theirs to Approval; the links are matched by path.
 */
async function checkApprovalNotices(ids: Map<string, string>): Promise<string> {
  const logged = async (handlerEmail: string) => {
    const address = `e2e-${randomUUID()}@acme.sa`;
    const response = await logOnBehalf(address, { handlerId: ids.get(handlerEmail) });
    check(response.status === 201, `the GC logs a request for ${handlerEmail}`, response.status);
    return response.body.id as string;
  };
  const commercialRequest = await logged(COMMERCIAL.email);
  const unsectionedRequest = await logged('handler1@acme.sa');

  for (const [account, id] of [
    [COMMERCIAL, commercialRequest],
    [{ email: 'handler1@acme.sa', password: PASSWORD }, unsectionedRequest],
  ] as const) {
    const signedIn = await login(account.password, account.email);
    check(signedIn.status === 200, `${account.email} signs in`, signedIn.status);
    for (const toStageKey of ['research', 'drafting', 'approval']) {
      const moved = await call('POST', `/requests/${id}/move`, { toStageKey });
      check(moved.status === 200, `${account.email} moves it to ${toStageKey}`, moved.status);
    }
  }

  const managerLink = await linkWithPath(MANAGER.email, `/requests/${commercialRequest}`, 5_000);
  checkLink(
    managerLink,
    new RegExp(`/requests/${commercialRequest}`),
    'the approval email to the section manager',
  );
  const gcLink = await linkWithPath(GC.email, `/requests/${unsectionedRequest}`, 5_000);
  checkLink(
    gcLink,
    new RegExp(`/requests/${unsectionedRequest}`),
    'the approval email to the GC for a request with no section',
  );
  // Both mails have arrived, so the sweep has run since both moves: nothing else is on its way.
  check(
    (await linkWithPath(MANAGER.email, `/requests/${unsectionedRequest}`, 0)) === null,
    'the manager gets no approval email for a request with no section',
  );
  check(
    (await linkWithPath(GC.email, `/requests/${commercialRequest}`, 0)) === null,
    "the GC gets no approval email for a Commercial request, which is its manager's",
  );
  return unsectionedRequest;
}

async function beforeRestart() {
  await checkCalendar();
  const ids = new Map<string, string>();
  const sectionIds = new Map<string, string | null>();
  for (const account of SEED) {
    const signedIn = await login(PASSWORD, account.email);
    check(signedIn.status === 200, `${account.email} signs in`, signedIn.status);
    const { user } = (await call('GET', '/me')).body ?? {};
    check(
      user?.name === account.name &&
        user?.locale === account.locale &&
        user?.timezone === 'Asia/Riyadh',
      `${account.email} is named "${account.name}" with locale ${account.locale} in Asia/Riyadh`,
      { name: user?.name, locale: user?.locale, timezone: user?.timezone },
    );
    ids.set(account.email, user?.id);
    sectionIds.set(account.email, (await call('GET', '/me')).body?.sectionId);
  }
  await checkSection(sectionIds);
  // checkSection left the manager signed in; the GC does the rest.
  const gcAgain = await login(GC.password);
  check(gcAgain.status === 200, `${GC.email} signs in again`, gcAgain.status);
  await checkRoster(sectionIds);
  await checkLeaverAndFormer();
  // checkLeaverAndFormer left the leaver signed in; the GC does the rest.
  await login(GC.password);
  await checkPolicies();
  const me = await call('GET', '/me');
  check(me.body?.roles?.includes('gc'), 'the GC has the gc role', me.body?.roles);

  const types = await call('GET', '/service-types');
  check(
    types.body?.items?.some((type: { attachmentRequired: boolean }) => type.attachmentRequired),
    'a service type requires an attachment',
  );

  const submitted = await submitRequest();
  check(submitted.status === 201, 'the GC submits a request', submitted.status);
  // The 201 holds only { id, reference } (contract v0.13.0); the clock is read like any caller does.
  const detail = await call('GET', `/requests/${submitted.body.id}`);
  check(detail.body?.submittedAt === PINNED_NOW, 'the clock is pinned', detail.body?.submittedAt);
  check(
    detail.body?.clock?.deadlineAt === NOTICE_DEADLINE,
    'the notice deadline is the documented one',
    detail.body?.clock?.deadlineAt,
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

  await checkSlaDeadlines(ids.get('handler1@acme.sa'));
  await checkRequestLogged(ids.get('handler1@acme.sa'));
  await checkDownload();

  const approvalRequestId = await checkApprovalNotices(ids);
  // Last of the checks that change the shared tenant: it appoints a new GC.
  await checkLifecycleEmails(ids, approvalRequestId);

  // Set up the restart check: lock the GC out, which only a fresh database undoes.
  for (let attempt = 0; attempt < ACCOUNT_FAILURE_LIMIT; attempt++) await login('wrong password');
  const locked = await login(GC.password);
  check(locked.status === 429, 'failed logins lock the GC out', locked.status);
}

/** Moves the profile's clock with the command docs/test-profile.md gives the frontend. */
async function moveClock(to: string) {
  // Async, so fetch notices the old container closing its connections and does not reuse one.
  await promisify(execFile)(
    'docker',
    ['compose', '-f', 'compose.e2e.yaml', 'up', '--no-deps', '--wait', 'api'],
    {
      cwd: `${import.meta.dirname}/../..`,
      env: { ...process.env, E2E_NOW: to },
      timeout: MOVE_TIMEOUT_MS,
    },
  );
  const me = await call('GET', '/me');
  check(me.status === 401, `after a move to ${to} the old session has expired`, me.status);
}

/**
 * A question and a court wait that last 3 working days, by moving the clock twice (issue #106):
 * the requests outlive the moves, and each deadline moves by exactly the paused working time.
 * A last move makes the seeded request late, which shows the sweep reads the moved clock too.
 * By then an invitation sent before the first move has run out, and is sent again (issue #113).
 */
async function clockMove() {
  const signIn = async (email: string) => {
    const signedIn = await login(PASSWORD, email);
    check(signedIn.status === 200, `${email} signs in`, signedIn.status);
  };
  const checkClock = async (
    id: string,
    what: string,
    deadlineAt: string | null,
    pause: { kind: string; since: string } | null,
  ) => {
    const { clock } = (await call('GET', `/requests/${id}`)).body ?? {};
    check(
      clock?.deadlineAt === deadlineAt &&
        (pause === null
          ? clock.pause === null
          : clock.pause?.kind === pause.kind && clock.pause.since === pause.since),
      what,
      clock,
    );
  };

  // Invited before the first move, so the link is past its 7 days after the last one.
  await signIn(IT.email);
  const contractor = `e2e-${randomUUID()}@lawpartners.sa`;
  const invited = await call('POST', '/users/invitations', {
    email: contractor,
    name: 'E2E Contractor',
    roles: [],
  });
  check(invited.status === 201, 'the IT-Admin invites a contractor', invited.status);
  const expired = await latestLink(contractor, 5_000);
  checkLink(expired, new RegExp(`/accept-invite\\?token=${TOKEN}`), "the contractor's invitation");
  const acceptInvite = (link: string) =>
    call('POST', '/auth/accept-invite', {
      token: new URL(link).searchParams.get('token'),
      name: 'E2E Contractor',
      password: PASSWORD,
      locale: 'en',
    });

  await signIn(COMMERCIAL.email);
  const submitted = {
    legal_opinion: await submitRequest('legal_opinion'),
    litigation_case: await submitRequest('litigation_case'),
  };
  const opinion: string = submitted.legal_opinion.body?.id;
  const litigation: string = submitted.litigation_case.body?.id;
  const both = [
    ['legal_opinion', opinion],
    ['litigation_case', litigation],
  ] as const;

  await signIn(GC.email);
  const picker = await call('GET', '/users?assignable=true');
  const handlerId = picker.body?.items?.find(
    (u: { email: string }) => u.email === 'handler1@acme.sa',
  )?.id;
  for (const [type, id] of both) {
    const accepted = await call('POST', `/requests/${id}/accept`, { handlerId });
    check(accepted.status === 200, `the GC accepts a ${type}`, accepted.status);
    const { before } = PAUSED_DEADLINES[type];
    await checkClock(id, `the ${type} is due ${before}`, before, null);
  }

  await moveClock(PAUSE_START);
  await signIn('handler1@acme.sa');
  const question = await call('POST', `/requests/${opinion}/messages`, {
    kind: 'question',
    body: 'Which contract is this about?',
    attachmentIds: [],
    answersMessageId: null,
  });
  check(question.status === 201, 'the handler asks a question', question.status);
  await checkClock(opinion, `the question pauses the clock at ${PAUSE_START}`, null, {
    kind: 'requester',
    since: PAUSE_START,
  });
  const waiting = await call('POST', `/requests/${litigation}/court-wait`, {
    nextHearingDate: '2026-11-12',
  });
  check(waiting.status === 200, 'the handler starts a court wait', waiting.status);
  await checkClock(litigation, `the court wait pauses the clock at ${PAUSE_START}`, null, {
    kind: 'court',
    since: PAUSE_START,
  });

  await moveClock(PAUSE_END);
  await signIn(COMMERCIAL.email);
  const answer = await call('POST', `/requests/${opinion}/messages`, {
    kind: 'answer',
    body: 'The supply contract.',
    attachmentIds: [],
    answersMessageId: question.body?.id,
  });
  check(answer.status === 201, 'the requester answers', answer.status);
  await signIn('handler1@acme.sa');
  const resumed = await call('POST', `/requests/${litigation}/court-resume`);
  check(resumed.status === 200, 'the handler ends the court wait', resumed.status);
  for (const [type, id] of both) {
    const { after } = PAUSED_DEADLINES[type];
    await checkClock(id, `after 3 paused working days the ${type} is due ${after}`, after, null);
  }

  await signIn(LEAVER.email);
  const seeded: string = (await call('GET', '/requests')).body?.items?.[0]?.id;
  await moveClock(SEEDED_REQUEST_LATE);
  checkLink(
    await linkWithPath(GC.email, `/requests/${seeded}`, 5_000),
    new RegExp(`/requests/${seeded}`),
    'the overdue email to the GC for the seeded request',
  );

  const late = await acceptInvite(expired ?? '');
  check(late.status === 400, 'on day 15 the invitation link has run out', late.status);
  await signIn(IT.email);
  const resent = await call('POST', `/users/${invited.body?.id}/invitation/resend`);
  check(resent.status === 200, 'the IT-Admin sends the invitation again', resent.status);
  const [newest] = await links(contractor, 5_000, 2);
  checkLink(newest ?? null, new RegExp(`/accept-invite\\?token=${TOKEN}`), 'the new invitation');
  const accepted = await acceptInvite(newest ?? '');
  check(accepted.status === 204, 'the new invitation link works', accepted.status);
  const old = await acceptInvite(expired ?? '');
  check(old.status === 400, 'the first invitation link stays refused', old.status);
}

async function afterRestart() {
  const signedIn = await login(GC.password);
  check(signedIn.status === 200, 'after a restart the lockout is gone', signedIn.status);
  const submitted = await submitRequest();
  // 2026-0001 is the leaver's seeded request, so the first request of a run is 2026-0002.
  check(
    submitted.body?.reference === '2026-0002',
    'after a restart the first request is 2026-0002 again',
    submitted.body?.reference,
  );
  const detail = await call('GET', `/requests/${submitted.body?.id}`);
  check(
    detail.body?.submittedAt === PINNED_NOW,
    'after a restart the clock is at the pinned instant',
    detail.body?.submittedAt,
  );
}

const step = process.argv[2];
if (step === 'before-restart') await beforeRestart();
else if (step === 'after-restart') await afterRestart();
else if (step === 'clock-move') await clockMove();
else {
  console.error(
    'usage: node test/profile/check-profile.ts before-restart|after-restart|clock-move',
  );
  process.exit(2);
}
