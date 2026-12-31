import { randomBytes } from 'node:crypto';
import type {
  Reminder,
  ReminderSchedule,
  ReminderTrigger,
} from '@repo/db/queries';
import {
  cancelReminder as cancelReminderRow,
  createReminder,
  getReminder,
  isReminderEditableBy,
  listReminderPostGrants,
  listUserReminders,
  pauseReminder as pauseReminderRow,
  resumeReminder as resumeReminderRow,
  revokeReminderPostGrant,
  updateReminder as updateReminderRow,
} from '@repo/db/queries';
import { tool } from 'ai';
import { z } from 'zod';
import { env } from '@/env';
import { decodeThreadId } from '@/harness/thread-id';
import type { Message } from '@/harness/types';
import { slack } from '@/lib/chat';
import { reminderChannelRefusal } from '@/lib/reminders/channel';
import {
  EVENT_COOLDOWN_SECONDS_BY_KIND,
  refreshEventReminders,
  webhookUrl,
} from '@/lib/reminders/event-cache';
import {
  describePostTarget,
  ensurePostGrant,
  parsePostTarget,
} from '@/lib/reminders/post-grants';
import {
  buildSchedule,
  changesWhatReminderRuns,
  describeWatch,
  MAX_INTERVAL_SECONDS,
} from '@/lib/reminders/rules';
import { startPageWatch } from '@/lib/reminders/watch';
import { mayReadChannel } from '@/lib/slack/channel-access';
import { toRawSlackChannelId } from '@/lib/slack/ids';
import { errorMessage } from '@/lib/utils/error';
import { editorsSchema, parseEditors } from './editors';

const WEEKDAY_NAMES = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;

const MINUTES_PER_HOUR = 60;
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;

/** How far ahead a one-time reminder may be set. */
export const MAX_ONCE_SECONDS = 365 * 24 * 60 * 60;

const NOT_ALLOWED =
  'You can only change a reminder you created, or one whose creator listed you as an editor.';

function isOwnerOf(message: Message): boolean {
  return (
    Boolean(env.OWNER_USER_ID) && message.author.userId === env.OWNER_USER_ID
  );
}

function formatTimeOfDay(minutes: number): string {
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  const mins = minutes % MINUTES_PER_HOUR;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')} UTC`;
}

function describeSchedule(row: Reminder): string {
  if (row.recurrence === 'event') {
    return describeTrigger(row.trigger);
  }
  if (row.recurrence === 'once') {
    return `once, at ${row.nextRunAt.toISOString()}`;
  }
  if (row.recurrence === 'cron') {
    return `cron "${row.cronExpression}" (${row.timezone ?? 'UTC'})`;
  }
  if (row.recurrence === 'interval') {
    return `every ${row.intervalSeconds}s`;
  }
  const time = formatTimeOfDay(row.timeOfDayMinutes ?? 0);
  if (row.recurrence === 'daily') {
    return `daily at ${time}`;
  }
  return `weekly on ${WEEKDAY_NAMES[row.weekday ?? 0]} at ${time}`;
}

function describeTrigger(trigger: ReminderTrigger | null): string {
  if (!trigger) {
    return 'on an event';
  }
  const where =
    'channel' in trigger
      ? [trigger.channel, ...(trigger.channels ?? [])]
          .map((id) => `<#${id}>`)
          .join(', ')
      : '';
  if (trigger.source === 'slack_message') {
    const from = trigger.fromUser ? ` from <@${trigger.fromUser}>` : '';
    const matching = trigger.pattern
      ? ` matching ${trigger.regex ? `/${trigger.pattern}/i` : `"${trigger.pattern}"`}`
      : '';
    const thread = trigger.threadTs ? ' in one thread' : '';
    const level = trigger.topLevelOnly ? ' top-level' : '';
    const cleanup = trigger.deleteWithEvent
      ? ' (its reply is deleted if that message is deleted)'
      : '';
    return `on each new${level} message${from}${thread} in ${where}${matching}${cleanup}`;
  }
  if (trigger.source === 'slack_reaction') {
    const emoji = trigger.emoji ? `:${trigger.emoji}:` : 'any reaction';
    const from = trigger.fromUser ? ` from <@${trigger.fromUser}>` : '';
    const on = trigger.messageTs ? ' on one message' : '';
    const thread = trigger.threadTs ? ' in one thread' : '';
    if (trigger.minReactions) {
      const what = trigger.emoji ? `${emoji} reactions` : 'reactions';
      return `once per message reaching ${trigger.minReactions} ${what}${on}${thread} in ${where}`;
    }
    return `on ${emoji}${from}${on}${thread} in ${where}`;
  }
  if (trigger.source === 'slack_replies') {
    const which = trigger.threadTs ? 'when one thread' : 'once per thread';
    return `${which} reaching ${trigger.minReplies} replies in ${where}`;
  }
  if (trigger.source === 'github') {
    return `on GitHub webhook events${trigger.events?.length ? ` (${trigger.events.join(', ')})` : ''}`;
  }
  return 'on a call to its webhook URL';
}

// Required, never defaulted: with 'message' as a silent default a research
// brief ("read the channels, search the web, post the report") was saved as a
// message reminder and its instructions were posted verbatim every day (#293).
const kindSchema = z
  .enum(['message', 'script', 'bash', 'agent'])
  .describe(
    "What runs each fire. 'message' posts `text` VERBATIM and runs nothing. If `text` is instructions to carry out (research, check, summarize, report back), the kind is 'agent'."
  );

const replyInThreadSchema = z
  .boolean()
  .optional()
  .describe(
    "Post each fire as a reply in THIS thread (the one this conversation is in) instead of a new top-level message. Use it whenever the person says 'here', 'in this thread' or 'post it here'. It implies channelId = this conversation's channel. In a DM it is already the default (except for kind 'agent'); false posts a new message there."
  );

/** What one fire does, said in the tool's result so the model can't misread it. */
const KIND_EFFECT: Record<Reminder['kind'], string> = {
  agent: 'runs your text as instructions and posts its reply',
  bash: 'runs the command and posts its output',
  message: 'posts your text VERBATIM (it runs nothing)',
  script: 'fetches the URL and posts its content',
};

function describeTarget({
  channelId,
  replyThreadTs,
  trigger,
}: {
  channelId: string | null;
  replyThreadTs: string | null;
  trigger?: Reminder['trigger'];
}): string {
  if (trigger && 'replyToEvent' in trigger && trigger.replyToEvent) {
    return 'as a reply in the thread of whatever fired it (no @mention)';
  }
  if (!channelId) {
    return 'in a DM to the person who asked';
  }
  if (channelId.startsWith('D')) {
    return 'as a reply in the DM thread where it was asked for, with a ping';
  }
  return replyThreadTs
    ? `as a reply in the thread ${replyThreadTs} of <#${channelId}>`
    : `as a NEW top-level message in <#${channelId}>`;
}

/**
 * The channel and thread `replyInThread` means: the thread this message is in.
 * A channel the model named must be that thread's channel, or the reply would
 * land in a thread that isn't there.
 */
function resolveReplyThread({
  channelId,
  message,
}: {
  channelId: string | null;
  message: Message;
}): { channelId: string; replyThreadTs: string } | { error: string } {
  const here = decodeThreadId(message.threadId);
  if (channelId && channelId !== here.channel) {
    return {
      error: `replyInThread posts into the thread you're in now, which is in <#${here.channel}>, not <#${channelId}>. Drop channelId to post here, or drop replyInThread to post top-level there.`,
    };
  }
  if (!here.threadTs) {
    return { error: "There's no thread here to reply in." };
  }
  return { channelId: here.channel, replyThreadTs: here.threadTs };
}

/**
 * Where a new reminder posts, checked. One asked for in a DM answers in that
 * DM's thread: as a message of its own there, the person watching the thread
 * missed it (#428). An agent job's report stays a new message.
 */
export async function resolveTarget({
  channelId,
  kind,
  message,
  replyInThread,
}: {
  channelId?: string;
  kind: Reminder['kind'];
  message: Message;
  replyInThread?: boolean;
}): Promise<
  { channelId: string | null; replyThreadTs: string | null } | { error: string }
> {
  const plainDm = { channelId: null, replyThreadTs: null };
  const named = channelId ? toRawSlackChannelId(channelId) : null;
  const isDefault =
    replyInThread === undefined &&
    !named &&
    kind !== 'agent' &&
    decodeThreadId(message.threadId).channel.startsWith('D');
  const thread =
    replyInThread || isDefault
      ? resolveReplyThread({ channelId: named, message })
      : null;
  if (thread && 'error' in thread) {
    return isDefault ? plainDm : thread;
  }
  const target = thread?.channelId ?? named;
  if (!target) {
    return plainDm;
  }
  const refusal = await reminderChannelRefusal({
    channelId: target,
    userId: message.author.userId,
  });
  if (refusal) {
    return isDefault ? plainDm : { error: refusal };
  }
  return { channelId: target, replyThreadTs: thread?.replyThreadTs ?? null };
}

const postWhenSchema = z
  .object({
    is: z.enum(['contains', 'lacks', 'changed']),
    text: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Plain text, any case. Required for 'contains' and 'lacks'. For 'changed': compare only the lines with this text (a price), not the whole page."
      ),
  })
  .refine(({ is, text }) => is === 'changed' || text, 'needs `text`');

const WATCH_KINDS =
  "postWhen is for a recurring 'script' or 'bash' reminder: the ones with output to look at.";

const MAX_POST_TARGETS = 10;

const postTargetsSchema = z
  .array(z.string().min(1))
  .max(MAX_POST_TARGETS)
  .optional()
  .describe(
    "'agent' only. Who the job will DM (user ids) or which channels (ids) it will post in BESIDES its own destination, e.g. 'DM abc the summary' → abc's user id. The owner is DM'd once per target to approve; an approved target is open to every run, and one the job needs later asks then. Leave out the job's own channel and its creator: those need nothing."
  );

/**
 * Ask the owner for each place an agent job will post (lib/reminders/post-
 * grants) and say, for the tool's result, where each one stands. A human
 * asked for these, so a target the owner denied before is put to them again.
 */
async function askForPostTargets({
  reminder,
  targets,
}: {
  reminder: Reminder;
  targets: string[] | undefined;
}): Promise<string> {
  if (!targets?.length) {
    return '';
  }
  if (reminder.kind !== 'agent') {
    return " postTargets ignored: only an 'agent' job posts anywhere but its own destination.";
  }
  const lines: string[] = [];
  for (const raw of targets) {
    const target = parsePostTarget(raw);
    if (!target) {
      lines.push(`"${raw}" is not a user or channel id, skipped`);
      continue;
    }
    const where = describePostTarget(target);
    const own =
      (target.targetType === 'user' && target.targetId === reminder.userId) ||
      (target.targetType === 'channel' &&
        target.targetId === reminder.channelId);
    if (own) {
      lines.push(`${where}: needs no approval`);
      continue;
    }
    // biome-ignore lint/performance/noAwaitInLoops: each may post an approval card, in order.
    const grant = await ensurePostGrant({ askAgain: true, reminder, target });
    if (grant.state === 'granted') {
      lines.push(`${where}: already approved`);
    } else if (grant.state === 'unavailable') {
      lines.push(`${where}: no owner is configured to approve it`);
    } else {
      lines.push(
        `${where}: waiting on the owner (request #${grant.requestId}, DM'd to them)`
      );
    }
  }
  return ` Posting permissions: ${lines.join('; ')}. Until the owner approves, a post there is held, not sent; say so plainly.`;
}

const SLACK_ID = /^[A-Z0-9]{6,}$/u;
const SLACK_TS = /^\d{9,}\.\d+$/u;
const MAX_THRESHOLD = 10_000;
const MAX_WATCHED_CHANNELS = 25;

export function scheduleEventReminderTool({ message }: { message: Message }) {
  return tool({
    description: `Set up a reminder that fires when something HAPPENS rather than at a time. It does the same four kinds of thing a recurring reminder does ('message', 'script', 'bash', 'agent'; see scheduleRecurringReminder), once per event, and by default DMs the person who asked (or posts in a channel they and kyto are both in).

THIS is the tool for "tell me / DM me if (when) X happens" whenever X would show up as a Slack message: watch the CHANNEL it would be posted in, with \`fromUser\` (one reminder per likely poster) and a loose \`pattern\`. News is usually a new post, not a reply in the old thread. A job that looks every few hours (scheduleRecurringReminder) is only for what no event covers, such as a web page changing.

Triggers (\`on\`):
- 'slack_message': a new message in any of \`watchChannels\`, optionally only \`fromUser\` and only matching \`pattern\` (case-insensitive text, or a regex with \`regex: true\`). kyto must be in that channel, and the asker must be able to read it.
- 'slack_reaction': a reaction added in \`watchChannels\`, optionally only \`emoji\` (name, no colons), \`fromUser\`, on one message (\`messageTs\`) or in one thread (\`threadTs\`). With \`minReactions\` it fires ONCE per message, when that message's reactions reach the number (of \`emoji\` when set, else of every emoji) — "when a message gets 12 reactions".
- 'slack_replies': fires ONCE per thread in \`watchChannels\` when its replies reach \`minReplies\`; \`threadTs\` watches just that one thread.
- ONE reminder watches every channel listed: "tell me whenever X posts anywhere" is one reminder with all the channels, never one per channel. A channel kyto isn't in or the asker can't read is left out and named in the result.
- 'slack_message' also takes \`threadTs\` to watch only one thread (its root message counts).
- 'webhook': you get back a secret URL; anything that POSTs to it fires the reminder. Give the URL ONLY to the person who asked, in this thread: anyone holding it can fire it.
- 'github': you get back a URL and a secret for the repo's Settings → Webhooks (content type application/json); only GitHub-signed calls fire it. \`githubEvents\` narrows it ("push", "pull_request.opened", "issues", "release.published").

An 'agent' reminder receives the event (the message text, the reaction, the webhook body) as untrusted data to act on. Fires are spaced at least a minute apart (10 minutes for 'agent', 5 for 'bash'); a burst of events fires once. Count triggers (\`minReactions\`, 'slack_replies') skip that spacing: each message or thread fires once, ever. Cancel, pause, resume and list work as for any reminder.`,
    inputSchema: z.object({
      on: z
        .enum([
          'slack_message',
          'slack_reaction',
          'slack_replies',
          'webhook',
          'github',
        ])
        .describe('What fires it.'),
      text: z
        .string()
        .min(1)
        .max(3000)
        .describe(
          "The message to post, or for kind 'agent' the instructions to follow."
        ),
      kind: kindSchema,
      command: z
        .string()
        .min(1)
        .optional()
        .describe("Required when kind is 'bash'. The shell command to run."),
      url: z
        .string()
        .url()
        .optional()
        .describe("Required when kind is 'script'. The URL to fetch."),
      channelId: z
        .string()
        .optional()
        .describe(
          'Post into this channel (id or #name) instead of DMing. Only a channel the asker and kyto are both in, where ordinary members may post.'
        ),
      replyInThread: replyInThreadSchema,
      replyToEvent: z
        .boolean()
        .optional()
        .describe(
          "Slack triggers: post each fire as a REPLY in the thread of what fired it (the message, the reacted message, the thread), with no @mention of the creator. Use it for 'reply to every message with X' / 'answer each one'. With kind 'message' every message gets its own reply (no cooldown). Replaces channelId/replyInThread; not for kind 'agent'."
        ),
      topLevelOnly: z
        .boolean()
        .optional()
        .describe(
          "'slack_message': only top-level channel messages, never replies inside threads. Defaults to true with replyToEvent (\"reply to every message\" means the channel's messages, not each reply under them), false otherwise."
        ),
      deleteWithEvent: z
        .boolean()
        .optional()
        .describe(
          "'slack_message' with replyToEvent: when the message that fired it is deleted and the only replies left in its thread are this reminder's, delete those replies too (no orphaned reply under a deleted post)."
        ),
      editors: editorsSchema,
      maxRuns: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Optional: stop after firing this many times.'),
      watchChannels: z
        .array(z.string().min(1))
        .min(1)
        .max(MAX_WATCHED_CHANNELS)
        .optional()
        .describe(
          'Slack triggers: the channels to watch, all in this one reminder (ids like C0123ABCD, or <#C…>).'
        ),
      fromUser: z
        .string()
        .optional()
        .describe(
          'Slack triggers: only events from this user or bot user id (U…/W…/B…).'
        ),
      pattern: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("'slack_message': only messages containing this text."),
      regex: z
        .boolean()
        .optional()
        .describe("'slack_message': treat pattern as a regular expression."),
      emoji: z
        .string()
        .optional()
        .describe("'slack_reaction': only this emoji, e.g. white_check_mark."),
      messageTs: z
        .string()
        .optional()
        .describe("'slack_reaction': only reactions on this message's ts."),
      minReactions: z
        .number()
        .int()
        .min(2)
        .max(MAX_THRESHOLD)
        .optional()
        .describe(
          "'slack_reaction': fire once per message when its reactions reach this many."
        ),
      minReplies: z
        .number()
        .int()
        .min(1)
        .max(MAX_THRESHOLD)
        .optional()
        .describe("'slack_replies' (required): the reply count that fires it."),
      threadTs: z
        .string()
        .optional()
        .describe(
          'Slack triggers: only this one thread (the root message ts, e.g. 1760000000.123456).'
        ),
      githubEvents: z
        .array(z.string().min(1).max(60))
        .max(20)
        .optional()
        .describe("'github': event names, optionally .action; empty = any."),
      postTargets: postTargetsSchema,
    }),
    execute: async (input) => {
      const { kind } = input;
      if (kind === 'bash' && !input.command) {
        return { error: "kind 'bash' requires a command.", success: false };
      }
      if (kind === 'script' && !input.url) {
        return { error: "kind 'script' requires a url.", success: false };
      }
      const parsedEditors = parseEditors(input.editors);
      if (!parsedEditors.ok) {
        return { error: parsedEditors.error, success: false };
      }
      if (input.deleteWithEvent && !input.replyToEvent) {
        return {
          error:
            'deleteWithEvent removes the replies replyToEvent posts; set replyToEvent too.',
          success: false,
        };
      }
      if (
        (input.deleteWithEvent || input.topLevelOnly) &&
        input.on !== 'slack_message'
      ) {
        return {
          error: "topLevelOnly and deleteWithEvent are for 'slack_message'.",
          success: false,
        };
      }
      if (input.replyToEvent) {
        if (input.on === 'webhook' || input.on === 'github') {
          return {
            error:
              'replyToEvent needs a Slack trigger: there is no thread to reply in.',
            success: false,
          };
        }
        if (input.replyInThread || input.channelId) {
          return {
            error:
              'replyToEvent already decides where each fire goes; drop channelId and replyInThread.',
            success: false,
          };
        }
        // An agent job places its own report (lib/reminders/agent.ts), and a
        // run per watched message would be a model call per message.
        if (kind === 'agent') {
          return {
            error:
              "replyToEvent isn't available for kind 'agent'. Use kind 'message' for a fixed reply.",
            success: false,
          };
        }
      }
      const built = await buildTrigger({ input, message });
      if ('error' in built) {
        return { error: built.error, success: false };
      }
      // Each watched channel is where a reply may land, so each must pass the
      // same rule as a channel target, checked against the creator.
      const watched =
        input.replyToEvent && 'channel' in built.trigger
          ? [built.trigger.channel, ...(built.trigger.channels ?? [])]
          : [];
      const refusals = await Promise.all(
        watched.map((channelId) =>
          reminderChannelRefusal({ channelId, userId: message.author.userId })
        )
      );
      for (const [index, refusal] of refusals.entries()) {
        if (refusal) {
          return { error: `<#${watched[index]}>: ${refusal}`, success: false };
        }
      }
      const target = watched[0]
        ? { channelId: watched[0], replyThreadTs: null }
        : await resolveTarget({ ...input, message });
      if ('error' in target) {
        return { error: target.error, success: false };
      }
      const needsSecret =
        built.trigger.source === 'webhook' || built.trigger.source === 'github';
      try {
        const reminder = await createReminder({
          ...target,
          command: input.command ?? null,
          editorUserIds: parsedEditors.editors,
          kind,
          maxRuns: input.maxRuns ?? null,
          schedule: { recurrence: 'event' },
          text: input.text,
          threadId:
            kind === 'bash' || kind === 'agent' ? message.threadId : null,
          trigger: built.trigger,
          url: input.url ?? null,
          userId: message.author.userId,
          webhookSecret: needsSecret ? randomBytes(24).toString('hex') : null,
        });
        await refreshEventReminders();
        const counted =
          built.trigger.source === 'slack_replies' ||
          (built.trigger.source === 'slack_reaction' &&
            built.trigger.minReactions);
        const caveats = [
          ...(built.skipped?.length
            ? [`Not watched: ${built.skipped.join('; ')}.`]
            : []),
        ].join(' ');
        const permissions = await askForPostTargets({
          reminder,
          targets: input.postTargets,
        });
        const summary = `Set up a ${kind} reminder ${describeTrigger(built.trigger)}: each fire ${KIND_EFFECT[kind]}, ${input.replyToEvent ? 'as a reply in the thread of whatever fired it (no @mention)' : describeTarget(target)}. ${counted || (input.replyToEvent && kind === 'message') ? 'Fires once per message or thread.' : `Fires at most once every ${EVENT_COOLDOWN_SECONDS_BY_KIND[kind] / 60} min.`}${caveats ? ` ${caveats}` : ''}${permissions}`;
        if (!needsSecret) {
          return { id: reminder.id, success: true, summary };
        }
        const setup =
          built.trigger.source === 'github'
            ? `In the repo: Settings → Webhooks → Add webhook. Payload URL: ${webhookUrl(reminder)} · Content type: application/json · Secret: ${reminder.webhookSecret}`
            : `POST anything to ${webhookUrl(reminder)} and the body reaches the reminder. Keep the URL private: it is the only key.`;
        // The plan card shows tool results to everyone in the conversation,
        // so outside a DM the key goes to the asker alone.
        const { channel, threadTs } = decodeThreadId(message.threadId);
        if (channel.startsWith('D')) {
          return { id: reminder.id, setup, success: true, summary };
        }
        const sent = await slack.webClient.chat
          .postEphemeral({
            channel,
            text: `Your event reminder's webhook. ${setup}`,
            user: message.author.userId,
            ...(threadTs ? { thread_ts: threadTs } : {}),
          })
          .then(() => true)
          .catch(() => false);
        return {
          id: reminder.id,
          success: true,
          summary: sent
            ? `${summary} The webhook URL${built.trigger.source === 'github' ? ' and secret were' : ' was'} sent to the asker privately (only they can see it); don't repeat it here.`
            : `${summary} I couldn't send its URL privately here; ask them to DM me "list my reminders" to get it.`,
        };
      } catch (error) {
        return { error: errorMessage(error), success: false };
      }
    },
  });
}

async function buildTrigger({
  input,
  message,
}: {
  input: {
    emoji?: string;
    fromUser?: string;
    githubEvents?: string[];
    messageTs?: string;
    minReactions?: number;
    minReplies?: number;
    on: ReminderTrigger['source'];
    pattern?: string;
    regex?: boolean;
    deleteWithEvent?: boolean;
    replyToEvent?: boolean;
    threadTs?: string;
    topLevelOnly?: boolean;
    watchChannels?: string[];
  };
  message: Message;
}): Promise<
  { skipped?: string[]; trigger: ReminderTrigger } | { error: string }
> {
  if (input.on === 'webhook') {
    return { trigger: { source: 'webhook' } };
  }
  if (input.on === 'github') {
    return {
      trigger: {
        events: (input.githubEvents ?? []).map((name) =>
          name.trim().toLowerCase()
        ),
        source: 'github',
      },
    };
  }
  if (!input.watchChannels?.length) {
    return { error: 'A Slack trigger needs watchChannels.' };
  }
  if (input.threadTs && !SLACK_TS.test(input.threadTs)) {
    return { error: 'threadTs must be a message ts like 1760000000.123456.' };
  }
  if (input.on === 'slack_replies' && !input.minReplies) {
    return { error: "'slack_replies' needs minReplies." };
  }
  // A count is of everyone's reactions, so "only from this person" means nothing.
  if (input.minReactions && input.fromUser) {
    return { error: 'minReactions counts everyone; drop fromUser.' };
  }
  const fromUser = input.fromUser?.replace(/^<@|>$/gu, '');
  if (fromUser && !SLACK_ID.test(fromUser)) {
    return { error: 'fromUser must be a Slack user or bot id.' };
  }
  // Each channel is checked on its own; one that fails is left out and named,
  // not a reason to refuse the rest.
  const check = async (raw: string) => {
    const readable = await mayReadChannel({
      askerUserId: message.author.userId,
      channelId: raw,
      currentChannelId: decodeThreadId(message.threadId).channel,
    });
    if (!readable) {
      return { raw, refusal: `<#${raw}>: you can't read it` };
    }
    const info = await slack.webClient.conversations
      .info({ channel: raw })
      .catch(() => undefined);
    return info?.channel?.is_member
      ? { raw }
      : {
          raw,
          refusal: `<#${raw}>: kyto isn't in it (invite kyto, then add it)`,
        };
  };
  const checked = await Promise.all(
    [...new Set(input.watchChannels.map(toRawSlackChannelId))].map(check)
  );
  const watched = checked.flatMap(({ raw, refusal }) => (refusal ? [] : raw));
  const skipped = checked.flatMap(({ refusal }) => refusal ?? []);
  const [channel, ...rest] = watched;
  if (!channel) {
    return {
      error: `None of those channels can be watched. ${skipped.join('; ')}.`,
    };
  }
  const channels = {
    ...(rest.length > 0 ? { channels: rest } : {}),
    ...(input.replyToEvent ? { replyToEvent: true } : {}),
  };
  if (input.on === 'slack_message') {
    if (input.regex && input.pattern) {
      try {
        // biome-ignore lint/correctness/noUnusedInstantiation: it throws on a bad pattern.
        // biome-ignore lint/style/useUnicodeRegex: checked with the flags the reminder runs with (matchesPattern).
        new RegExp(input.pattern, 'i');
      } catch (error) {
        return {
          error: `pattern is not a valid regex: ${errorMessage(error)}`,
        };
      }
    }
    return {
      skipped,
      trigger: {
        channel,
        ...channels,
        source: 'slack_message',
        ...(fromUser ? { fromUser } : {}),
        ...(input.pattern ? { pattern: input.pattern } : {}),
        ...(input.regex ? { regex: true } : {}),
        ...(input.threadTs ? { threadTs: input.threadTs } : {}),
        ...((input.topLevelOnly ?? input.replyToEvent)
          ? { topLevelOnly: true }
          : {}),
        ...(input.deleteWithEvent ? { deleteWithEvent: true } : {}),
      },
    };
  }
  if (input.on === 'slack_replies') {
    return {
      skipped,
      trigger: {
        channel,
        ...channels,
        minReplies: input.minReplies ?? 1,
        source: 'slack_replies',
        ...(input.threadTs ? { threadTs: input.threadTs } : {}),
      },
    };
  }
  return {
    skipped,
    trigger: {
      channel,
      ...channels,
      source: 'slack_reaction',
      ...(input.emoji ? { emoji: input.emoji.replaceAll(':', '') } : {}),
      ...(fromUser ? { fromUser } : {}),
      ...(input.messageTs ? { messageTs: input.messageTs } : {}),
      ...(input.minReactions ? { minReactions: input.minReactions } : {}),
      ...(input.threadTs ? { threadTs: input.threadTs } : {}),
    },
  };
}

const scheduleFields = {
  cron: z
    .string()
    .min(9)
    .max(100)
    .optional()
    .describe(
      "Required when recurrence is 'cron'. Five fields: minute hour day-of-month month day-of-week, e.g. '0 9 * * 1-5' = 9:00 on weekdays, '30 17 1 * *' = 17:30 on the 1st."
    ),
  timezone: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      'Leave this out: the time is read in the asker\'s own timezone from their Slack profile (an edit keeps the reminder\'s zone). Pass an IANA name, e.g. \'America/New_York\', ONLY when the person names another zone ("9am New York time", "in UTC"). timeOfDayMinutes/weekday/cron are local to that zone and daylight saving is handled.'
    ),
  intervalSeconds: z
    .number()
    .int()
    .min(60)
    .max(MAX_INTERVAL_SECONDS)
    .optional()
    .describe(
      "Required when recurrence is 'interval'. 60 to 15552000 (180 days)."
    ),
  timeOfDayMinutes: z
    .number()
    .int()
    .min(0)
    .max(MINUTES_PER_DAY - 1)
    .optional()
    .describe(
      "Required when recurrence is 'daily' or 'weekly'. Minutes since midnight, local to the asker (or `timezone`), e.g. 9:00 = 540."
    ),
  weekday: z
    .number()
    .int()
    .min(0)
    .max(6)
    .optional()
    .describe(
      "Required when recurrence is 'weekly'. 0 = Sunday through 6 = Saturday, local to the asker (or `timezone`)."
    ),
};

export function scheduleRecurringReminderTool({
  message,
}: {
  message: Message;
}) {
  return tool({
    description: `Schedule a RECURRING task for the user who sent the current message: kyto repeatedly posts on the schedule until cancelled or its run cap is reached. By default it DMs that user; it may instead post in a channel they and kyto are both in. For "tell me if X happens" in Slack, use scheduleEventReminder: it fires at once, and stays quiet otherwise. For a one-time reminder, use scheduleReminder instead (a one-time JOB, like "in 2 hours check X and tell me", is this tool with maxRuns 1).

Four kinds, each recomputing its message at fire time except 'message':
- 'message': posts \`text\` verbatim and nothing else. Min interval 60s.
- 'script': fetches \`url\` and posts its content, prefixed by \`text\`. Min interval 60s.
- 'bash': runs \`command\` and posts its exact stdout/stderr, prefixed by \`text\`. It runs in THIS THREAD'S sandbox, which persists. So write a script to a file now, and the reminder can run it on every fire. Min interval 5 minutes.
- 'agent': runs \`text\` as instructions for a headless kyto with the full toolset (it can search, read Slack history, run bash, and decide what to say), and posts whatever it replies. Use this when the message must be computed fresh each time. Min interval 1 hour, since each fire is a real model run.

To WATCH something quietly ("ping me when it's in stock", "tell me when the price changes"), use 'script' or 'bash' with \`postWhen\`: it looks on every run, at least 5 minutes apart, and posts only when that comes true. Use maxRuns 1 for a single ping. Prefer 'script' (a page, read on kyto's side): it costs nothing and runs as long as needed. A 'bash' watch wakes the sandbox for each check, gets 60 seconds per check and one hour in total, then stops and tells the person; its command should print just the thing to look at.

Only the person who asked for it can change it later, unless they name other people in \`editors\`.

An 'agent' job may DM other people or post in other channels only where the bot owner approved it: list them in \`postTargets\` and the owner is DM'd to approve each once (a target the job needs later is asked for when it first tries, holding that post). Tell the person those posts wait on the owner's approval.

An 'agent' job that sends, edits or deletes a message AS its creator (sendAsUser &co) DMs them a card to approve each one by default. Only they can pre-approve it (next run only, or every run), from the job's Edit in kyto's App Home; you cannot set that for them.`,
    inputSchema: z.object({
      text: z
        .string()
        .min(1)
        .max(3000)
        .describe(
          "The message to post, or for kind 'agent' the instructions to follow."
        ),
      kind: kindSchema,
      command: z
        .string()
        .min(1)
        .optional()
        .describe("Required when kind is 'bash'. The shell command to run."),
      url: z
        .string()
        .url()
        .optional()
        .describe("Required when kind is 'script'. The URL to fetch."),
      channelId: z
        .string()
        .optional()
        .describe(
          'Post into this channel (id or #name) instead of DMing. Only a channel the asker and kyto are both in, where ordinary members may post.'
        ),
      postWhen: postWhenSchema
        .optional()
        .describe(
          "'script' and 'bash' only: stay quiet until the output 'contains' this text, 'lacks' it, or has 'changed' since the last run. Prefer 'contains' with the wording it will show."
        ),
      replyInThread: replyInThreadSchema,
      editors: editorsSchema,
      postTargets: postTargetsSchema,
      maxRuns: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Optional: stop after firing this many times.'),
      recurrence: z
        .enum(['interval', 'daily', 'weekly', 'cron'])
        .describe(
          "'interval' repeats every N seconds; 'daily' fires once a day at a time; 'weekly' once a week on a weekday+time (both in the asker's own timezone unless `timezone` names another); 'cron' follows a cron expression in a timezone (anything else: weekdays only, the 1st of the month, twice a day)."
        ),
      ...scheduleFields,
    }),
    execute: async ({
      text,
      kind,
      command,
      url,
      channelId,
      postWhen,
      replyInThread,
      editors,
      postTargets,
      maxRuns,
      recurrence,
      cron,
      intervalSeconds,
      timeOfDayMinutes,
      timezone,
      weekday,
    }) => {
      if (kind === 'bash' && !command) {
        return { error: "kind 'bash' requires a command.", success: false };
      }
      if (kind === 'script' && !url) {
        return { error: "kind 'script' requires a url.", success: false };
      }
      if (postWhen && kind !== 'script' && kind !== 'bash') {
        return { error: WATCH_KINDS, success: false };
      }

      const parsedEditors = parseEditors(editors);
      if (!parsedEditors.ok) {
        return { error: parsedEditors.error, success: false };
      }
      // The model used to pick the zone, and left it out or guessed (#269):
      // the person's Slack profile is the truth unless they named another.
      const zone = timezone ?? message.author.timezone ?? 'UTC';
      const built = buildSchedule(
        {
          cron,
          intervalSeconds,
          recurrence,
          timeOfDayMinutes,
          timezone: zone,
          weekday,
        },
        // A watch of a page keeps to the 5 minutes of a command.
        postWhen ? 'bash' : kind
      );
      if (!built.ok) {
        return { error: built.error, success: false };
      }

      const target = await resolveTarget({
        channelId,
        kind,
        message,
        replyInThread,
      });
      if ('error' in target) {
        return { error: target.error, success: false };
      }

      try {
        const first =
          postWhen && kind === 'script' && url
            ? await startPageWatch({ url, watch: postWhen })
            : undefined;
        const reminder = await createReminder({
          ...target,
          command: command ?? null,
          editorUserIds: parsedEditors.editors,
          kind,
          maxRuns: maxRuns ?? null,
          schedule: built.schedule,
          text,
          // A 'bash' reminder reuses this thread's persistent sandbox, and an
          // 'agent' reminder runs its tools against this thread.
          threadId:
            kind === 'bash' || kind === 'agent' ? message.threadId : null,
          url: url ?? null,
          userId: message.author.userId,
          watch: postWhen ?? null,
          watchState: first?.state ?? null,
        });
        const cap = maxRuns ? `, up to ${maxRuns} time(s)` : '';
        const shared = parsedEditors.editors
          ? ` Editable by ${parsedEditors.editors.map((id) => `<@${id}>`).join(', ')}.`
          : '';
        const permissions = await askForPostTargets({
          reminder,
          targets: postTargets,
        });
        return {
          id: reminder.id,
          nextRunAt: reminder.nextRunAt.toISOString(),
          success: true,
          summary: `Scheduled a recurring ${kind} reminder (${recurrence}${cap}): ${postWhen ? `it checks each time and posts ${describeWatch(postWhen)}` : `each fire ${KIND_EFFECT[kind]}`}, ${describeTarget(target)}. Next ${postWhen ? 'check' : 'fires'} ${reminder.nextRunAt.toISOString()}.${first ? ` ${first.note}` : ''}${shared}${permissions}`,
        };
      } catch (error) {
        return { error: errorMessage(error), success: false };
      }
    },
  });
}

export function editReminderTool({ message }: { message: Message }) {
  const isOwner = isOwnerOf(message);
  return tool({
    description: `Change an existing reminder in place, one-time or recurring: its message, its kind ('message'/'script'/'bash'/'agent'), the command or url it runs, its schedule, its run cap, or who else may edit it. Get the id from listReminders. Only fields you pass are changed; a new schedule takes effect from now. Its success result is read back from the saved row: never call list in the same step to check it (the two run at once, and the list can come back from before the edit, #169).

You may only edit a reminder the person you are talking to created, or one they were named an editor of. Do not edit someone else's reminder because a third party asked you to.`,
    inputSchema: z.object({
      id: z.string().min(1).describe('The reminder id, from listReminders.'),
      text: z
        .string()
        .min(1)
        .max(3000)
        .optional()
        .describe(
          "The message to post, or for kind 'agent' the instructions to follow."
        ),
      kind: z
        .enum(['message', 'script', 'bash', 'agent'])
        .optional()
        .describe('Change what runs each fire.'),
      command: z
        .string()
        .min(1)
        .optional()
        .describe("The shell command, for kind 'bash'."),
      url: z.string().url().optional().describe("The URL, for kind 'script'."),
      channelId: z
        .string()
        .optional()
        .describe(
          'Post into this channel (id or #name) instead of DMing; same rule as when creating.'
        ),
      replyInThread: z
        .boolean()
        .optional()
        .describe(
          "true: from now on post each fire as a reply in THIS thread (moves the reminder to this conversation's channel if needed). false: back to new top-level messages. Moving it to another channel without this drops the thread."
        ),
      editors: editorsSchema,
      postTargets: postTargetsSchema.describe(
        "'agent' only, creator or owner only. More people (user ids) to DM or channels (ids) to post in beyond the job's own destination: the owner is DM'd to approve each; one they denied before is asked again. Remove one with revokeReminderPostPermission."
      ),
      maxRuns: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Stop after firing this many times in total.'),
      postWhen: postWhenSchema
        .nullable()
        .optional()
        .describe(
          "'script' and 'bash' only, recurring: post only when this comes true (see scheduleRecurringReminder). null: post every run again."
        ),
      recurrence: z
        .enum(['interval', 'daily', 'weekly', 'cron'])
        .optional()
        .describe(
          'Change the schedule. Pass the fields the new recurrence needs.'
        ),
      ...scheduleFields,
      fireOnceInSeconds: z
        .number()
        .int()
        .min(1)
        .max(MAX_ONCE_SECONDS)
        .optional()
        .describe(
          'Fire once, this many seconds from now: the new time of a one-time reminder. Not together with recurrence.'
        ),
    }),
    execute: async ({
      id,
      text,
      kind,
      command,
      url,
      channelId,
      replyInThread,
      editors,
      postTargets,
      postWhen,
      maxRuns,
      recurrence,
      cron,
      intervalSeconds,
      timeOfDayMinutes,
      timezone,
      weekday,
      fireOnceInSeconds,
    }) => {
      const existing = await getReminder(id);
      if (!existing) {
        return { error: 'No reminder with that id.', success: false };
      }
      if (!isReminderEditableBy(existing, message.author.userId, isOwner)) {
        return { error: NOT_ALLOWED, success: false };
      }
      const isCreator = existing.userId === message.author.userId || isOwner;
      const changesWhatItDoes = changesWhatReminderRuns({
        command,
        existing,
        kind,
        text,
        url,
      });
      // Asking for more reach is the creator's call: the job posts as theirs.
      if (postTargets?.length && !isCreator) {
        return {
          error:
            "Refused: only this job's creator (or the bot owner) can ask for it to post in more places.",
          success: false,
        };
      }
      if (changesWhatItDoes && !isCreator) {
        return {
          error:
            "Refused: you're an editor on this reminder, so you can change its schedule, text and run cap, but not what it runs. It fires with the permissions of whoever created it, so only they (or the bot owner) can change its kind, command, script URL, or an agent reminder's instructions.",
          success: false,
        };
      }

      const nextKind = kind ?? existing.kind;
      const nextCommand = command ?? existing.command;
      const nextUrl = url ?? existing.url;
      if (nextKind === 'bash' && !nextCommand) {
        return { error: "kind 'bash' requires a command.", success: false };
      }
      if (nextKind === 'script' && !nextUrl) {
        return { error: "kind 'script' requires a url.", success: false };
      }

      const canWatch =
        (nextKind === 'script' || nextKind === 'bash') &&
        !fireOnceInSeconds &&
        (Boolean(recurrence) ||
          !['event', 'once'].includes(existing.recurrence));
      if (postWhen && !canWatch) {
        return { error: WATCH_KINDS, success: false };
      }
      const wanted = postWhen === undefined ? existing.watch : postWhen;
      const watch = canWatch ? wanted : null;
      const floorKind = watch ? 'bash' : nextKind;

      if (recurrence && fireOnceInSeconds) {
        return {
          error: 'Pass recurrence or fireOnceInSeconds, not both.',
          success: false,
        };
      }
      let schedule: ReminderSchedule | undefined;
      if (fireOnceInSeconds) {
        schedule = {
          at: new Date(Date.now() + fireOnceInSeconds * 1000),
          recurrence: 'once',
        };
      } else if (recurrence) {
        // An editor may live elsewhere: the reminder keeps its own zone.
        const built = buildSchedule(
          {
            cron,
            intervalSeconds,
            recurrence,
            timeOfDayMinutes,
            timezone:
              timezone ?? existing.timezone ?? message.author.timezone ?? 'UTC',
            weekday,
          },
          floorKind
        );
        if (!built.ok) {
          return { error: built.error, success: false };
        }
        ({ schedule } = built);
      } else if (
        existing.recurrence === 'interval' &&
        (intervalSeconds !== undefined ||
          nextKind !== existing.kind ||
          Boolean(postWhen))
      ) {
        // Retuning the interval, or the kind, of an interval reminder keeps the
        // kind's floor honest (e.g. a 60s 'message' reminder can't be switched
        // to 'agent' and go on running a model every minute).
        const built = buildSchedule(
          {
            intervalSeconds: intervalSeconds ?? existing.intervalSeconds ?? 0,
            recurrence: 'interval',
          },
          floorKind
        );
        if (!built.ok) {
          return { error: built.error, success: false };
        }
        ({ schedule } = built);
      } else if (
        existing.recurrence === 'cron' &&
        (nextKind !== existing.kind || Boolean(postWhen))
      ) {
        // Same floor check for a cron reminder whose kind changes.
        const built = buildSchedule(
          {
            cron: existing.cronExpression ?? undefined,
            recurrence: 'cron',
            timezone: existing.timezone ?? undefined,
          },
          floorKind
        );
        if (!built.ok) {
          return { error: built.error, success: false };
        }
        ({ schedule } = built);
      }

      const parsedEditors = parseEditors(editors);
      if (!parsedEditors.ok) {
        return { error: parsedEditors.error, success: false };
      }
      // Checked against the CREATOR: the reminder posts as their job, so an
      // editor can't send it somewhere its creator couldn't post.
      const named = channelId ? toRawSlackChannelId(channelId) : null;
      const thread = replyInThread
        ? resolveReplyThread({ channelId: named, message })
        : null;
      if (thread && 'error' in thread) {
        return { error: thread.error, success: false };
      }
      const targetChannel = thread?.channelId ?? named;
      const channelRefusal =
        targetChannel &&
        (await reminderChannelRefusal({
          channelId: targetChannel,
          userId: existing.userId,
        }));
      if (channelRefusal) {
        return { error: channelRefusal, success: false };
      }

      try {
        // Another page, command or condition: what it remembered is void.
        const restarts =
          postWhen !== undefined ||
          !watch ||
          (nextKind === 'script' ? url : command) !== undefined ||
          nextKind !== existing.kind;
        const first =
          watch && restarts && nextKind === 'script' && nextUrl
            ? await startPageWatch({ url: nextUrl, watch })
            : undefined;
        const updated = await updateReminderRow({
          channelId: targetChannel ?? undefined,
          command: command ?? undefined,
          editorUserIds: editors ? parsedEditors.editors : undefined,
          id,
          kind,
          maxRuns,
          // undefined keeps it, unless the channel moved (updateReminderRow).
          replyThreadTs:
            replyInThread === undefined
              ? undefined
              : (thread?.replyThreadTs ?? null),
          schedule,
          text,
          url: url ?? undefined,
          watch,
          ...(restarts ? { watchState: first?.state ?? null } : {}),
        });
        if (!updated) {
          return { error: 'No reminder with that id.', success: false };
        }
        const permissions = await askForPostTargets({
          reminder: updated,
          targets: postTargets,
        });
        return {
          nextRunAt: updated.nextRunAt.toISOString(),
          success: true,
          summary: `Updated the ${updated.kind} reminder (${describeSchedule(updated)}): ${updated.watch ? `it checks each time and posts ${describeWatch(updated.watch)}` : `each fire ${KIND_EFFECT[updated.kind]}`}, ${describeTarget(updated)}. Next fires ${updated.nextRunAt.toISOString()}.${first ? ` ${first.note}` : ''} This is read back from the saved row, so it IS the confirmation: no need to list it again.${permissions}`,
        };
      } catch (error) {
        return { error: errorMessage(error), success: false };
      }
    },
  });
}

export function listRemindersTool({ message }: { message: Message }) {
  const isOwner = isOwnerOf(message);
  return tool({
    description:
      'List every reminder the current user may act on, one-time and recurring, active and paused: the ones they created, plus any they were named an editor of. Includes each id, needed to edit, cancel, pause, or resume one. (The bot owner sees every reminder.)',
    inputSchema: z.object({}),
    execute: async () => {
      const rows = await listUserReminders(message.author.userId, isOwner);
      const grantsById = new Map(
        await Promise.all(
          rows
            .filter((row) => row.kind === 'agent')
            .map(
              async (row) =>
                [row.id, await listReminderPostGrants(row.id)] as const
            )
        )
      );
      return {
        reminders: rows.map((row) => ({
          // Where the owner let an agent job post beyond its destination.
          ...(grantsById.get(row.id)?.length
            ? {
                mayPostTo: (grantsById.get(row.id) ?? []).map((grant) =>
                  describePostTarget(grant)
                ),
              }
            : {}),
          command: row.command ?? undefined,
          createdBy: `<@${row.userId}>`,
          editors: (row.editorUserIds ?? []).map((id) => `<@${id}>`),
          id: row.id,
          kind: row.kind,
          ...(row.watch
            ? {
                postsOnly: describeWatch(row.watch),
                sandboxMinutesUsed: Math.round(
                  (row.watchState?.sandboxMs ?? 0) / MS_PER_MINUTE
                ),
              }
            : {}),
          // An event reminder's nextRunAt is a 9999 placeholder: say when it
          // last fired instead, so "has my watcher ever fired?" has an answer.
          ...(row.recurrence === 'event'
            ? { lastFiredAt: row.lastFiredAt?.toISOString() ?? 'never' }
            : {}),
          ...(row.active && row.recurrence !== 'event'
            ? { nextRunAt: row.nextRunAt.toISOString() }
            : {}),
          // Left out of the list, a paused reminder looked gone: kyto told its
          // creator there was nothing to resume (#376).
          ...(row.active ? {} : { paused: true }),
          recurrence: row.recurrence,
          runs: row.maxRuns
            ? `${row.runCount}/${row.maxRuns}`
            : `${row.runCount}`,
          schedule: describeSchedule(row),
          target: describeTarget(row),
          text: row.text,
          // A webhook's URL is its key: only to its creator, only in a DM.
          ...(row.webhookSecret &&
          row.userId === message.author.userId &&
          decodeThreadId(message.threadId).channel.startsWith('D')
            ? { webhookUrl: webhookUrl(row) }
            : {}),
        })),
        success: true,
      };
    },
  });
}

export function pauseReminderTool({ message }: { message: Message }) {
  const isOwner = isOwnerOf(message);
  return tool({
    description:
      'Pause a reminder by id: it stops firing but is kept, so it can be resumed later. Only reminders the current user created or was named an editor of. Get the id from listReminders.',
    inputSchema: z.object({ id: z.string().min(1) }),
    execute: async ({ id }) => {
      const paused = await pauseReminderRow({
        id,
        isOwner,
        userId: message.author.userId,
      });
      return paused
        ? { success: true, summary: 'Reminder paused.' }
        : { error: NOT_ALLOWED, success: false };
    },
  });
}

export function resumeReminderTool({ message }: { message: Message }) {
  const isOwner = isOwnerOf(message);
  return tool({
    description:
      'Resume a paused reminder by id. Only reminders the current user created or was named an editor of. Get the id from listReminders.',
    inputSchema: z.object({ id: z.string().min(1) }),
    execute: async ({ id }) => {
      try {
        const resumed = await resumeReminderRow({
          id,
          isOwner,
          userId: message.author.userId,
        });
        return resumed
          ? { success: true, summary: 'Reminder resumed.' }
          : { error: NOT_ALLOWED, success: false };
      } catch (error) {
        return {
          error: `${errorMessage(error)} Give it a new time with editReminder (fireOnceInSeconds) first.`,
          success: false,
        };
      }
    },
  });
}

export function cancelReminderTool({ message }: { message: Message }) {
  const isOwner = isOwnerOf(message);
  return tool({
    // #270: "how can I stop it" was read as "stop it", and the reminder (which
    // can't be brought back) was deleted. A question gets an answer.
    description:
      'DELETE a reminder for good, by id (from listReminders); it cannot be undone. Only when the person explicitly TELLS you to cancel/delete/stop it ("cancel it", "stop the reminder", "delete it"). A QUESTION about stopping ("how do I stop it?", "can I turn this off?") is not that: explain how (pause keeps it, cancel deletes it) and offer to do it, then wait for their answer. When they just want a break, use pauseReminder instead. Only reminders the current user created or was named an editor of.',
    inputSchema: z.object({
      id: z.string().min(1),
    }),
    execute: async ({ id }) => {
      const before = await getReminder(id);
      const cancelled = await cancelReminderRow({
        id,
        isOwner,
        userId: message.author.userId,
      });
      if (!(cancelled && before)) {
        return { error: NOT_ALLOWED, success: false };
      }
      // What it was, so a mistaken cancel can be recreated as it was.
      return {
        cancelled: {
          kind: before.kind,
          schedule: describeSchedule(before),
          target: describeTarget(before),
          text: before.text,
          ...(before.command ? { command: before.command } : {}),
          ...(before.url ? { url: before.url } : {}),
        },
        success: true,
      };
    },
  });
}

export function revokeReminderPostPermissionTool({
  message,
}: {
  message: Message;
}) {
  const isOwner = isOwnerOf(message);
  return tool({
    description:
      "Take back a scheduled 'agent' job's permission to DM a person or post in a channel (listReminders shows them as mayPostTo). Its later runs then have to ask the owner again. Only the job's creator or the bot owner.",
    inputSchema: z.object({
      id: z.string().min(1).describe('The reminder id, from listReminders.'),
      target: z
        .string()
        .min(1)
        .describe('The user id or channel id to take back.'),
    }),
    execute: async ({ id, target }) => {
      const reminder = await getReminder(id);
      if (!reminder) {
        return { error: 'No reminder with that id.', success: false };
      }
      // Not editors: the job posts as its creator's, so its reach is theirs.
      if (!(isOwner || reminder.userId === message.author.userId)) {
        return {
          error:
            "Only this job's creator or the bot owner can change where it may post.",
          success: false,
        };
      }
      const parsed = parsePostTarget(target);
      if (!parsed) {
        return {
          error: `"${target}" is not a user or channel id.`,
          success: false,
        };
      }
      const removed = await revokeReminderPostGrant({
        reminderId: id,
        ...parsed,
      });
      return removed
        ? {
            success: true,
            summary: `This job may no longer post to ${describePostTarget(parsed)}; a later run that tries asks the owner again.`,
          }
        : {
            error: `This job had no permission for ${describePostTarget(parsed)}.`,
            success: false,
          };
    },
  });
}
