/** Mailpit's HTTP API, the way a test (or the phase demo) reads what the app emailed. */
const MAILPIT = 'http://127.0.0.1:58025/api/v1';

/** `created` is when Mailpit received it, an ISO time, so the newest of several can be told apart. */
export type CaughtEmail = { subject: string; text: string; created: string };

async function call(path: string, init?: RequestInit) {
  const response = await fetch(`${MAILPIT}${path}`, {
    signal: AbortSignal.timeout(10_000),
    ...init,
  });
  if (!response.ok) throw new Error(`Mailpit ${path} answered ${response.status}`);
  return response;
}

/** Forgets everything caught for one recipient, so a test counts only its own mail. */
export async function clearMailTo(address: string) {
  await call(`/search?query=${encodeURIComponent(`to:"${address}"`)}`, { method: 'DELETE' });
}

export async function mailTo(address: string): Promise<CaughtEmail[]> {
  const found = await call(`/search?query=${encodeURIComponent(`to:"${address}"`)}`);
  const { messages } = (await found.json()) as {
    messages: { ID: string; Subject: string; Created: string }[];
  };
  return Promise.all(
    messages.map(async ({ ID, Subject, Created }) => {
      const detail = (await (await call(`/message/${ID}`)).json()) as { Text: string };
      return { subject: Subject, text: detail.Text, created: Created };
    }),
  );
}
