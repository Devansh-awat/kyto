import type { MessageOrigin } from '@repo/db/queries';
import { getMessageOrigin } from '@repo/db/queries';
import { z } from 'zod';
import { env } from '@/env';
import { kytoIdentityOf } from '@/features/thread-cleanup';
import { decodeThreadId } from '@/harness/thread-id';
import { mrkdwn, plainText } from '@/harness/views';
import { bot, slack } from '@/lib/chat';
import logger from '@/lib/logger';
import { toLogError } from '@/lib/utils/error';

// "Get info": a message shortcut anyone can use on a kyto message to see why
// kyto posted it (whose request, or which reminder) and report it to the
// owner. The origin is recorded when the message is posted
// (lib/message-origins); this only reads it.

const INFO_SHORTCUT = 'kyto_message_info';
const REPORT_CALLBACK = 'kyto_message_report';
const REASON_BLOCK = 'reason';
const MAX_REASON_CHARS = 1000;
// A person filing reports faster than this is flooding the owner's DM.
const MAX_REPORTS_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;
// Recording started with this release; older messages have no origin.
const RECORDED_SINCE = '16 Dec 2026';

const recentReports = new Map<string, number[]>();

// Round-tripped through the modal, so parsed, not trusted.
const metadataSchema = z.object({
  channelId: z.string().min(1),
  identity: z.enum(['account', 'app']),
  ts: z.string().min(1),
});

/** "16 Dec 2026 at 14:05", in the reader's own timezone. */
function slackDate(ts: string): string {
  const seconds = Math.floor(Number(ts));
  return `<!date^${seconds}^{date_short_pretty} at {time}|${new Date(seconds * 1000).toISOString()}>`;
}

/** Where a turn ran, without naming a DM or private group to outsiders. */
function askedWhere({
  channelId,
  origin,
}: {
  channelId: string;
  origin: MessageOrigin;
}): string {
  if (!origin.threadId) {
    return '';
  }
  const { channel } = decodeThreadId(origin.threadId);
  if (channel === channelId) {
    return '';
  }
  return channel.startsWith('C')
    ? ` They asked in <#${channel}>.`
    : ' They asked in a private conversation.';
}

function describeOrigin({
  channelId,
  origin,
}: {
  channelId: string;
  origin: MessageOrigin | undefined;
}): string {
  if (!origin) {
    return `kyto has no record of why it posted this. Messages from before ${RECORDED_SINCE} aren't recorded, and records are kept for a year.`;
  }
  if (origin.kind === 'reminder') {
    const trigger = origin.detail ? `\nThis run was ${origin.detail}.` : '';
    return `Sent by a reminder that <@${origin.userId}> set up.${trigger}`;
  }
  if (origin.kind === 'reply') {
    return `Part of kyto's answer to <@${origin.userId}>.${askedWhere({ channelId, origin })}`;
  }
  return 'kyto posted this on its own (a notice, prompt or card), not because someone asked.';
}

bot.onMessageShortcut(INFO_SHORTCUT, async (event) => {
  const identity = kytoIdentityOf(event.message);
  if (!identity) {
    if (event.responseUrl) {
      await fetch(event.responseUrl, {
        body: JSON.stringify({
          response_type: 'ephemeral',
          text: "Get info only works on kyto's own messages.",
        }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined);
    }
    return;
  }
  const origin = await getMessageOrigin({
    channel: event.channelId,
    ts: event.message.ts,
  }).catch((error: unknown): undefined => {
    logger.warn(toLogError(error), '[message-info] could not read an origin');
  });
  const who = identity === 'app' ? 'the kyto app' : "kyto's user account";
  await slack.webClient.views
    .open({
      trigger_id: event.triggerId,
      view: {
        blocks: [
          {
            text: mrkdwn(
              `*Posted by* ${who}, ${slackDate(event.message.ts)}.\n\n*Why:* ${describeOrigin({ channelId: event.channelId, origin })}`
            ),
            type: 'section',
          },
          { type: 'divider' },
          {
            block_id: REASON_BLOCK,
            element: {
              action_id: 'value',
              max_length: MAX_REASON_CHARS,
              multiline: true,
              placeholder: plainText('What is wrong with it? (optional)'),
              type: 'plain_text_input',
            },
            hint: plainText(
              "Reporting sends this message's link, the details above and your note to kyto's owner."
            ),
            label: plainText('Report it'),
            optional: true,
            type: 'input',
          },
        ],
        callback_id: REPORT_CALLBACK,
        close: plainText('Close'),
        private_metadata: JSON.stringify({
          channelId: event.channelId,
          identity,
          ts: event.message.ts,
        }),
        submit: plainText('Report'),
        title: plainText('About this message'),
        type: 'modal',
      },
    })
    .catch((error: unknown) => {
      logger.warn(toLogError(error), '[message-info] could not open the info');
    });
});

bot.onModalSubmit(REPORT_CALLBACK, (event) => {
  const parsed = metadataSchema.safeParse(
    (() => {
      try {
        return JSON.parse(event.privateMetadata ?? '');
      } catch {
        return null;
      }
    })()
  );
  if (!parsed.success) {
    return { action: 'clear' };
  }
  const reporterId = event.user.userId;
  const now = Date.now();
  const recent = (recentReports.get(reporterId) ?? []).filter(
    (at) => now - at < HOUR_MS
  );
  if (recent.length >= MAX_REPORTS_PER_HOUR) {
    return {
      action: 'errors',
      errors: {
        [REASON_BLOCK]: `You've sent ${MAX_REPORTS_PER_HOUR} reports in the last hour. Try again later.`,
      },
    };
  }
  recentReports.set(reporterId, [...recent, now]);
  // Slack wants the modal answered within 3s.
  sendReport({
    ...parsed.data,
    reason: event.values[REASON_BLOCK]?.trim() ?? '',
    reporterId,
  }).catch((error: unknown) => {
    logger.error(toLogError(error), '[message-info] report failed');
  });
  return { action: 'clear' };
});

async function sendReport({
  channelId,
  identity,
  reason,
  reporterId,
  ts,
}: z.infer<typeof metadataSchema> & {
  reason: string;
  reporterId: string;
}): Promise<void> {
  const ownerId = env.OWNER_USER_ID;
  if (!ownerId) {
    logger.warn({ channelId, ts }, '[message-info] report with no owner set');
    return;
  }
  const [origin, link] = await Promise.all([
    getMessageOrigin({ channel: channelId, ts }).catch(() => undefined),
    slack.webClient.chat
      .getPermalink({ channel: channelId, message_ts: ts })
      .then((result) => result.permalink)
      .catch(() => undefined),
  ]);
  const owner = await bot.openDM(ownerId);
  await owner.post({
    markdown: [
      `*<@${reporterId}> reported a message by ${identity === 'app' ? 'the kyto app' : "kyto's user account"}*: ${link ?? `${channelId} ${ts}`}`,
      `*Why it was posted:* ${describeOrigin({ channelId, origin })}${origin?.reminderId ? ` (reminder \`${origin.reminderId}\`)` : ''}`,
      `*Their note:* ${reason || '_none_'}`,
      'Delete it with the "Delete message" shortcut on the message.',
    ].join('\n'),
  });
  logger.info({ channelId, reporterId, ts }, '[message-info] message reported');
  await slack.webClient.chat
    .postEphemeral({
      channel: channelId,
      text: "Thanks, kyto's owner got your report.",
      user: reporterId,
    })
    .catch(() => undefined);
}
