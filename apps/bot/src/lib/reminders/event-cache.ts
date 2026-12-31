import type { Reminder, ReminderKind } from '@repo/db/queries';
import { listActiveEventReminders } from '@repo/db/queries';
import { env } from '@/env';
import logger from '@/lib/logger';
import { errorMessage } from '@/lib/utils/error';

// The event reminders in force, apart from what matches and fires them
// (./events), so the tools that create and edit them don't load the scheduler.

// Two events in one burst (a flurry of messages, a GitHub push of ten
// commits) fire a reminder once; a 'bash' or 'agent' fire is a sandbox or a
// model run, so those wait longer.
export const EVENT_COOLDOWN_SECONDS_BY_KIND: Record<ReminderKind, number> = {
  agent: 10 * 60,
  bash: 5 * 60,
  message: 60,
  script: 60,
};
export const WEBHOOK_PREFIX = '/_hooks/';

let cache: Reminder[] = [];

export function activeEventReminders(): readonly Reminder[] {
  return cache;
}

export async function refreshEventReminders(): Promise<void> {
  cache = await listActiveEventReminders().catch((error: unknown) => {
    logger.warn(
      { err: errorMessage(error) },
      '[reminders] could not load event reminders'
    );
    return cache;
  });
}

export function webhookUrl(reminder: Reminder): string {
  const base = `https://${env.SITES_PUBLIC_HOST}${WEBHOOK_PREFIX}${reminder.id}`;
  return reminder.trigger?.source === 'webhook'
    ? `${base}/${reminder.webhookSecret ?? ''}`
    : base;
}
