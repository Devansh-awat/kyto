import type { WebClient } from '@slack/web-api';
import { tool } from 'ai';
import { z } from 'zod';
import { channelIdFromThreadId } from '@/harness/thread-id';
import type { Message } from '@/harness/types';
import { slack } from '@/lib/chat';
import { toRawSlackChannelId } from '@/lib/slack/ids';
import { channelTags, READS_TAG } from '@/lib/slack/rule-tags';
import { askerSlackToken, slackAuthorizeUrl } from '@/lib/slack-oauth';
import { errorMessage } from '@/lib/utils/error';
import { isIgnoredText } from '@/lib/utils/message';
import { parseMoment } from './conversation-read';
import { rememberRepeatReads } from './repeat-reads';
import { channelsOf } from './search-slack';
import { dmSourceNote, markStoredSelfMention } from './utils';

// "What did I do today?" (#429). Without this kyto wrote scripts that read the
// history of all 221 channels someone is in: 7 minutes a try, out of its call
// budget halfway, and blind to every thread reply. Slack's search has all of it
// by author, 100 messages a call.

const PAGE = 100;
const MAX_PAGES = 15;
const PAGES_AT_ONCE = 5;
const DAY_SECONDS = 86_400;
const MS_PER_SECOND = 1000;
const MAX_TOTAL_CHARS = 60_000;
const TEXT_CUTS = [500, 250, 120, 60];

const responseSchema = z.looseObject({
  error: z.string().optional(),
  messages: z
    .looseObject({
      matches: z
        .array(
          z.looseObject({
            channel: z
              .looseObject({
                id: z.string().optional(),
                is_im: z.boolean().optional(),
                is_mpim: z.boolean().optional(),
                is_private: z.boolean().optional(),
                name: z.string().optional(),
              })
              .optional(),
            permalink: z.string().nullish(),
            text: z.string().nullish(),
            ts: z.string().nullish(),
            user: z.string().nullish(),
          })
        )
        .optional(),
      paging: z.looseObject({ pages: z.number().optional() }).optional(),
      total: z.number().optional(),
    })
    .optional(),
  ok: z.boolean(),
});

interface Post {
  channelId: string;
  channelName: string;
  isPrivate: boolean;
  text: string;
  threadTs?: string;
  ts: string;
}

const isoOf = (ts: string) =>
  new Date(Number(ts) * MS_PER_SECOND).toISOString();

/** The posts by channel, busiest first, cut to fit one tool result. */
export function byChannel(posts: Post[]) {
  const groups = new Map<string, Post[]>();
  for (const post of [...posts].sort((a, b) => Number(a.ts) - Number(b.ts))) {
    groups.set(post.channelId, [...(groups.get(post.channelId) ?? []), post]);
  }
  const line = ({ cut: limit, post }: { cut: number; post: Post }) => {
    const text = post.text.replace(/\s+/gu, ' ').trim();
    const shown = text.length > limit ? `${text.slice(0, limit)}…` : text;
    const inThread =
      post.threadTs && post.threadTs !== post.ts
        ? ` [in thread ${post.threadTs}]`
        : '';
    return `${isoOf(post.ts).slice(0, 16)}Z ${post.ts}${inThread}: ${shown}`;
  };
  const size = (limit: number) =>
    posts.reduce((sum, post) => sum + line({ cut: limit, post }).length, 0);
  const smallest = Math.min(...TEXT_CUTS);
  const cut = TEXT_CUTS.find((at) => size(at) <= MAX_TOTAL_CHARS) ?? smallest;
  return {
    channels: [...groups.values()]
      .sort((a, b) => b.length - a.length)
      .map((group) => ({
        channel: `#${group[0]?.channelName} (${group[0]?.channelId})`,
        ...(group[0]?.isPrivate ? { isPrivate: true } : {}),
        count: group.length,
        messages: group.map((post) => line({ cut, post })),
      })),
    cut,
  };
}

export function readUserActivityTool({ message }: { message: Message }) {
  const askerUserId = message.author.userId;
  return tool({
    description:
      'Everything ONE person posted in Slack in a time range, thread replies included, grouped by channel, in one call of a few seconds. For "what did I do today", "what has X been up to", a daily or weekly recap of a person. Use it instead of reading the history of each channel they are in. It sees what the person asking can see: with their own Slack account connected that is everything, else the channels they are in that kyto\'s account can read. A line is `time ts [in thread …]: text`; read one whole with readConversationHistory.',
    inputSchema: z.object({
      channelId: z
        .string()
        .optional()
        .describe('Only their messages in this channel.'),
      since: z
        .string()
        .default('24h')
        .describe(
          'Start of the range: "24h", "7d", a UTC date or time (2026-12-18, 2026-12-18T06:00Z), or "all". "Today" is the person\'s own day: pass its start and end in their timezone, with the offset (2026-12-18T00:00-06:00).'
        ),
      until: z
        .string()
        .optional()
        .describe('End of the range, same formats. Default: now.'),
      userId: z
        .string()
        .optional()
        .describe('Whose messages (a Slack user id). Default: the asker.'),
    }),
    execute: rememberRepeatReads(
      async ({ channelId, since, until, userId }) => {
        const author =
          userId
            ?.trim()
            .replace(/^<@(?<userId>[A-Z0-9]+)(?:\|[^>]*)?>$/u, '$1') ||
          askerUserId;
        try {
          return await readActivity({ author, channelId, since, until });
        } catch (error) {
          return { error: errorMessage(error), success: false };
        }
      }
    ),
  });

  async function readActivity({
    author,
    channelId,
    since,
    until,
  }: {
    author: string;
    channelId?: string;
    since: string;
    until?: string;
  }) {
    const oldest =
      since.trim().toLowerCase() === 'all'
        ? undefined
        : Number(parseMoment({ value: since }));
    const latest = until?.trim()
      ? Number(parseMoment({ end: true, value: until }))
      : undefined;
    // Slack's dates are whole days in the searching account's own timezone: a
    // day wider on each side, then cut to the exact range here.
    const day = (seconds: number) =>
      new Date(seconds * MS_PER_SECOND).toISOString().slice(0, 10);
    const query = [
      `from:<@${author}>`,
      ...(channelId ? [`in:<#${toRawSlackChannelId(channelId)}>`] : []),
      ...(oldest ? [`after:${day(oldest - 2 * DAY_SECONDS)}`] : []),
      ...(latest ? [`before:${day(latest + 2 * DAY_SECONDS)}`] : []),
    ].join(' ');

    // The asker's own token sees exactly what they do. Without one, kyto's
    // account searches, and only channels the asker is in are kept, as in
    // searchSlack: it also sees private channels and DMs they are not in.
    const token = await askerSlackToken(askerUserId);
    if (!(token || slack.userAccountId)) {
      const connect = slackAuthorizeUrl(askerUserId);
      return {
        error: `Slack search is unavailable.${connect ? ` The person can connect their own Slack account: ${connect}` : ''}`,
        success: false,
      };
    }
    const client: WebClient = token
      ? slack.webClient
      : slack.requireUserAccountClient();
    const mine = token ? undefined : await channelsOf(askerUserId);
    mine?.add(channelIdFromThreadId(message.threadId));

    const page = async (number: number) => {
      const { error, messages, ok } = responseSchema.parse(
        await client.apiCall('search.messages', {
          count: PAGE,
          page: number,
          query,
          sort: 'timestamp',
          sort_dir: 'desc',
          ...(token ? { token } : {}),
        })
      );
      if (!ok) {
        throw new Error(`Slack search failed: ${error ?? 'unknown'}`);
      }
      return messages;
    };
    const first = await page(1);
    const pages = Math.min(first?.paging?.pages ?? 1, MAX_PAGES);
    const found = [...(first?.matches ?? [])];
    for (let from = 2; from <= pages; from += PAGES_AT_ONCE) {
      const numbers = Array.from(
        { length: Math.min(PAGES_AT_ONCE, pages - from + 1) },
        (_, index) => from + index
      );
      // biome-ignore lint/performance/noAwaitInLoops: the next batch only if this one didn't reach far enough back.
      const more = await Promise.all(numbers.map(page));
      found.push(...more.flatMap((messages) => messages?.matches ?? []));
      const last = Number(found.at(-1)?.ts ?? 0);
      if (oldest !== undefined && last < oldest) {
        break;
      }
    }
    const reached = Number(found.at(-1)?.ts ?? 0);
    const isWhole =
      (first?.paging?.pages ?? 1) <= pages ||
      (oldest !== undefined && reached < oldest);

    const posts = new Map<string, Post>();
    for (const { channel, permalink, text, ts, user } of found) {
      const id = channel?.id;
      const at = Number(ts);
      if (
        !(id && ts) ||
        user !== author ||
        at < (oldest ?? 0) ||
        at > (latest ?? Number.POSITIVE_INFINITY) ||
        (mine && !mine.has(id)) ||
        isIgnoredText(text ?? '')
      ) {
        continue;
      }
      posts.set(`${id} ${ts}`, {
        channelId: id,
        channelName: channel.name ?? id,
        isPrivate: Boolean(
          channel.is_private || channel.is_im || channel.is_mpim
        ),
        text: markStoredSelfMention(text ?? ''),
        threadTs: /[?&]thread_ts=(?<threadTs>[\d.]+)/u.exec(
          permalink ?? ''
        )?.[1],
        ts,
      });
    }
    // RFC 2i: nothing out of a channel that forbids agents reading it.
    const ids = [...new Set([...posts.values()].map((post) => post.channelId))];
    const closed = new Set<string>();
    await Promise.all(
      ids.map(async (id) => {
        if ((await channelTags(id)).rules.has(READS_TAG)) {
          closed.add(id);
        }
      })
    );
    const kept = [...posts.values()].filter(
      (post) => !closed.has(post.channelId)
    );
    const { channels, cut } = byChannel(kept);
    const dmNote = await dmSourceNote({
      channelIds: channels.map(
        ({ channel }) => /\((?<channelId>\w+)\)$/u.exec(channel)?.[1]
      ),
      currentThreadId: message.threadId,
    });
    const connect = token ? undefined : slackAuthorizeUrl(askerUserId);
    return {
      ...(dmNote ? { dmSource: dmNote } : {}),
      channels,
      complete: isWhole,
      note: [
        `${kept.length} messages by ${author} in ${channels.length} channels, thread replies included, times in UTC, texts cut at ${cut} characters.`,
        isWhole
          ? ''
          : `STOPPED at ${found.length} messages: nothing before ${reached ? isoOf(String(reached)) : 'that'} was read. Narrow the range for those.`,
        token
          ? 'Read with the asker’s own Slack account.'
          : `Read with kyto's account: DMs, private channels it isn't in and channels the asker isn't in are missing.${connect ? ` For those they can connect their own Slack account: ${connect}` : ''}`,
      ]
        .filter(Boolean)
        .join(' '),
      success: true,
    };
  }
}
