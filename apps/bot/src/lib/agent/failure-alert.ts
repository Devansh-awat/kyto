import { env } from '@/env';
import { decodeThreadId } from '@/harness/thread-id';
import { bot, slack } from '@/lib/chat';
import { isKytoBug } from '@/lib/errors';
import { BudgetExhaustedError } from '@/lib/errors/budget-exhausted';
import logger from '@/lib/logger';
import { errorMessage } from '@/lib/utils/error';

// One alert per kind of failure per window: an outage fails every turn at
// once, and the owner needs to hear about it once, not forty times.
const ALERT_WINDOW_MS = 10 * 60_000;
const DETAIL_MAX_CHARS = 1500;
const lastAlertAt = new Map<string, number>();

/**
 * Tells the owner, by DM, that a turn failed in a way the person was told
 * about: a bug in kyto's own code, or every model failing. The person's
 * message only says "the owner's been told"; this is what makes it true.
 */
export async function alertOwnerOfFailure({
  error,
  modelsFailed,
  threadId,
}: {
  error: unknown;
  modelsFailed: boolean;
  threadId: string;
}): Promise<void> {
  const bug = isKytoBug(error);
  // A spent daily budget is expected, and has its own notices.
  const outage = modelsFailed && !(error instanceof BudgetExhaustedError);
  if (!(env.OWNER_USER_ID && (bug || outage))) {
    return;
  }
  const kind = bug ? error.name : 'every model failed';
  const now = Date.now();
  if (now - (lastAlertAt.get(kind) ?? 0) < ALERT_WINDOW_MS) {
    return;
  }
  lastAlertAt.set(kind, now);
  try {
    const { channel, threadTs } = decodeThreadId(threadId);
    const permalink = threadTs
      ? await slack.webClient.chat
          .getPermalink({ channel, message_ts: threadTs })
          .then((result) => result.permalink)
          .catch(() => undefined)
      : undefined;
    const where = permalink ? `<${permalink}|this thread>` : `<#${channel}>`;
    const detail = (
      bug ? (error.stack ?? error.message) : errorMessage(error)
    ).slice(0, DETAIL_MAX_CHARS);
    const dm = await bot.openDM(env.OWNER_USER_ID);
    await dm.post({
      markdown: `:rotating_light: a turn failed in ${where}: *${kind}*. alerts for this kind are muted for 10 minutes.\n\`\`\`\n${detail}\n\`\`\``,
    });
  } catch (alertError) {
    logger.warn(
      { err: errorMessage(alertError), threadId },
      '[agent] could not alert the owner of a failed turn'
    );
  }
}
