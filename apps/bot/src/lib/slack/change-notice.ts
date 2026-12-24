import { z } from 'zod';
import { slack } from '@/lib/chat';
import logger from '@/lib/logger';
import { errorMessage } from '@/lib/utils/error';

// How far back the system message can be: it was posted by the call that just
// returned, so a few seconds is plenty and anything older is someone else's.
const LOOKBACK_SECONDS = 60;

const historySchema = z.looseObject({
  messages: z
    .array(z.looseObject({ subtype: z.string().optional(), ts: z.string() }))
    .optional(),
});

/**
 * Say who asked for a channel change kyto just made.
 *
 * Slack credits the change to kyto ("kyto set the channel topic"), so the
 * channel can't tell who actually wanted it, and a member who disliked the
 * change had nobody to ask. The note goes in the THREAD of Slack's own system
 * message, never as a new top-level post: a non-owner's action must not start
 * one (GATING.md). Slack takes no replies under a topic or purpose change
 * (`cannot_reply_to_message`, #431): there kyto's own reply says who asked
 * (setChannelTopic). Best effort; a missing note never fails the change.
 */
export async function creditPin({
  channel,
  requesterId,
}: {
  channel: string;
  requesterId: string;
}): Promise<void> {
  try {
    const history = historySchema.parse(
      await slack.webClient.conversations.history({
        channel,
        limit: 10,
        oldest: String(Date.now() / 1000 - LOOKBACK_SECONDS),
      })
    );
    const notice = history.messages?.find(
      (message) => message.subtype === 'pinned_item'
    );
    if (!notice) {
      return;
    }
    await slack.webClient.chat.postMessage({
      channel,
      text: `Changed at <@${requesterId}>'s request.`,
      thread_ts: notice.ts,
    });
  } catch (error) {
    logger.warn(
      { channel, err: errorMessage(error) },
      '[change-notice] could not credit the pin'
    );
  }
}
