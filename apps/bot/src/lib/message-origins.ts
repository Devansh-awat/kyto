import { AsyncLocalStorage } from 'node:async_hooks';
import { pruneMessageOrigins, recordMessageOrigin } from '@repo/db/queries';
import { setPostObserver } from '@/harness/harness';
import logger, { threadLogContext } from '@/lib/logger';
import { errorMessage } from '@/lib/utils/error';

// Why each kyto message exists, for the "Get info" shortcut
// (features/message-info). Every post is seen by the harness's post observer;
// what was running when it was posted says why: a reminder fire (set below),
// else a turn (lib/logger's threadLogContext carries who it answers), else
// kyto on its own.

const RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Set around a reminder fire, so its posts (and its agent job's) name it. */
export const reminderOrigin = new AsyncLocalStorage<{
  creatorId: string;
  /** What set off an event reminder, in words. */
  detail?: string;
  reminderId: string;
}>();

export function startMessageOrigins(): void {
  setPostObserver(({ channel, identity, ts }) => {
    const reminder = reminderOrigin.getStore();
    const turn = threadLogContext.getStore();
    const origin = reminder
      ? {
          detail: reminder.detail ?? null,
          kind: 'reminder' as const,
          reminderId: reminder.reminderId,
          threadId: turn?.threadId ?? null,
          userId: reminder.creatorId,
        }
      : {
          detail: null,
          kind: turn?.userId ? ('reply' as const) : ('system' as const),
          reminderId: null,
          threadId: turn?.threadId ?? null,
          userId: turn?.userId ?? null,
        };
    recordMessageOrigin({ channel, identity, ts, ...origin }).catch(
      (error: unknown) => {
        logger.warn(
          { channel, err: errorMessage(error), ts },
          '[message-origins] could not record a post'
        );
      }
    );
  });
  const prune = () =>
    pruneMessageOrigins(new Date(Date.now() - RETENTION_MS)).catch(
      (error: unknown) => {
        logger.warn(
          { err: errorMessage(error) },
          '[message-origins] prune failed'
        );
      }
    );
  prune();
  setInterval(prune, PRUNE_INTERVAL_MS).unref();
}
