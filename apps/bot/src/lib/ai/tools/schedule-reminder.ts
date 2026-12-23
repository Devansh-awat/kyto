import { createReminder } from '@repo/db/queries';
import { tool } from 'ai';
import { z } from 'zod';
import type { Message } from '@/harness/types';
import { reminderChannelRefusal } from '@/lib/reminders/channel';
import { toRawSlackChannelId } from '@/lib/slack/ids';
import { errorMessage } from '@/lib/utils/error';
import { MAX_ONCE_SECONDS, resolveReplyThread } from './reminders';

export function scheduleReminderTool({ message }: { message: Message }) {
  return tool({
    description:
      'Schedule a ONE-TIME reminder for the user who sent the current message, up to a year ahead: a DM to them, or a post in a channel that @mentions them. It fires once and is over. They can see, change or cancel it before then: listReminders gives its id, then editReminder or cancelReminder. A request to be reminded once ("in 215 days", "on 30 May") is always this tool, never a recurring reminder: a weekly job that checks the date posts every week, which is exactly what they did not ask for.',
    inputSchema: z.object({
      text: z.string().min(1).max(3000),
      seconds: z
        .number()
        .int()
        .min(1)
        .max(MAX_ONCE_SECONDS)
        .describe('How long from now, in seconds (up to 365 days).'),
      channelId: z
        .string()
        .optional()
        .describe(
          'Post in this channel (id or #name) instead of their DM. Only one the asker and kyto are both in, where ordinary members may post.'
        ),
      replyInThread: z
        .boolean()
        .optional()
        .describe(
          'true: post it as a reply in THIS thread ("remind me here"). Not in a DM.'
        ),
    }),
    execute: async ({ channelId, replyInThread, seconds, text }) => {
      const named = channelId ? toRawSlackChannelId(channelId) : null;
      const thread = replyInThread
        ? resolveReplyThread({ channelId: named, message })
        : null;
      if (thread && 'error' in thread) {
        return { error: thread.error, success: false };
      }
      const target = thread?.channelId ?? named;
      const refusal =
        target &&
        (await reminderChannelRefusal({
          channelId: target,
          userId: message.author.userId,
        }));
      if (refusal) {
        return { error: refusal, success: false };
      }
      try {
        const reminder = await createReminder({
          channelId: target,
          kind: 'message',
          replyThreadTs: thread?.replyThreadTs ?? null,
          schedule: {
            at: new Date(Date.now() + seconds * 1000),
            recurrence: 'once',
          },
          text,
          userId: message.author.userId,
        });
        let where = 'as a DM to them';
        if (target) {
          where = `in <#${target}>${thread ? ', in this thread' : ''}, mentioning them`;
        }
        return {
          id: reminder.id,
          scheduledFor: reminder.nextRunAt.toISOString(),
          success: true,
          summary: `One-time reminder set for ${reminder.nextRunAt.toISOString()}, ${where}. They can change or cancel it by asking, or cancel it in kyto's App Home.`,
          userId: message.author.userId,
        };
      } catch (error) {
        return { error: errorMessage(error), success: false };
      }
    },
  });
}
