import type { Deps } from '../deps.ts';
import type { EmailRef } from './commands/send-outbox-email.ts';
import { selectDueEmailIds } from './queries.ts';

/** The most emails one sweep pass sends; a longer backlog drains over the next passes. */
const BATCH_SIZE = 100;

/** The pending emails whose time has come, oldest first. */
export function findDueEmails({ db, now }: Pick<Deps, 'db' | 'now'>): Promise<EmailRef[]> {
  return selectDueEmailIds(db, now(), BATCH_SIZE);
}
