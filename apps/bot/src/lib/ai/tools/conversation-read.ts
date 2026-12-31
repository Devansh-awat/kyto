import type { WebClient } from '@slack/web-api';
import { z } from 'zod';
import { readReplies } from '@/harness/replies';
import type { Message } from '@/harness/types';
import { slack } from '@/lib/chat';
import { mapConcurrent } from '@/lib/utils/concurrency';
import { isHiddenFromBot } from '@/lib/utils/message';
import { markStoredSelfMention } from './utils';

// The reading half of readConversationHistory: which messages, from whose
// access, and how they are shown.

const MS_PER_SECOND = 1000;
const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_UNIT = {
  d: SECONDS_PER_DAY,
  h: 3600,
  m: 60,
  w: 604_800,
} as const;
/** A Slack message ts (`1791695940.351679`); a real cursor is base64. */
export const MESSAGE_TS = /^\d+\.\d+$/u;
const SPAN = /^(?<amount>\d+)\s*(?<unit>d|h|m|w)$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const DATE_TIME =
  /^\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:\d{2})?$/u;
const HAS_ZONE = /(?:z|[+-]\d{2}:\d{2})$/u;

// A busy channel's last two weeks were 1000+ messages and 140+ threads, read
// with 11 calls and a stated gap (#201). One call pages the window, bounded.
export const WINDOW_MAX_MESSAGES = 1000;
const WINDOW_PAGE = 200;
const WINDOW_THREAD_PAGES = 5;
export const WINDOW_MAX_THREADS = 60;
const WINDOW_THREAD_REPLIES = 200;
const WINDOW_THREAD_CONCURRENCY = 5;
const WINDOW_TEXT_MAX = 1500;
const INDEX_TEXT_CHARS = 200;
const INDEX_MAX = 100;
const REACTION_PEOPLE = 10;

/**
 * "14d" / "36h" / "2w" / "90m" ago, a UTC date or date and time, or a message
 * ts, as a Slack ts. A bare date ends a range at the END of that day.
 */
export function parseMoment({
  end = false,
  now = Date.now(),
  value,
}: {
  end?: boolean;
  now?: number;
  value: string;
}): string {
  const text = value.trim().toLowerCase();
  if (MESSAGE_TS.test(text)) {
    return text;
  }
  const span = SPAN.exec(text);
  let seconds = Number.NaN;
  if (span) {
    const unit = span[2] as keyof typeof SECONDS_PER_UNIT;
    seconds = now / MS_PER_SECOND - Number(span[1]) * SECONDS_PER_UNIT[unit];
  } else if (DATE.test(text)) {
    seconds =
      Date.parse(`${text}T00:00:00Z`) / MS_PER_SECOND +
      (end ? SECONDS_PER_DAY : 0);
  } else if (DATE_TIME.test(text)) {
    const iso = text.replace(' ', 'T').toUpperCase();
    seconds = Date.parse(HAS_ZONE.test(text) ? iso : `${iso}Z`) / MS_PER_SECOND;
  }
  if (!Number.isFinite(seconds)) {
    throw new Error(
      `"${value}" is not a time: use a span like 14d, 36h or 2w, a UTC date or time like 2026-11-01 or 2026-11-01T18:30, or a message ts.`
    );
  }
  return seconds.toFixed(6);
}

/** Whose access a conversation is read with. */
export interface Reader {
  channel: (options: ReadOptions) => Promise<Page>;
  thread: (threadTs: string, options: ReadOptions) => Promise<Page>;
}
interface ReadOptions {
  cursor?: string;
  latest?: string;
  limit: number;
  maxPages?: number;
  oldest?: string;
}
/** Messages oldest first; `nextCursor` = older ones in the bounds were not read. */
interface Page {
  messages: Message[];
  nextCursor?: string;
}

/** kyto's app, or (in its own conversation only) kyto's user account. */
export function kytoReader({
  asUserAccount,
  channelId,
}: {
  asUserAccount: boolean;
  channelId: string;
}): Reader {
  return {
    channel: async (options) => {
      if (asUserAccount) {
        return slack.fetchMessages(channelId, {
          ...options,
          asUserAccount: true,
        });
      }
      const page = await slack.fetchChannelMessages(channelId, options);
      return { ...page, messages: page.messages.reverse() };
    },
    thread: (threadTs, options) =>
      slack.fetchMessages(`${channelId}:${threadTs}`, {
        ...options,
        ...(asUserAccount ? { asUserAccount: true } : {}),
      }),
  };
}

/** The asker's own Slack account: exactly the conversations they are in. */
export function askerReader({
  channel,
  client,
}: {
  channel: string;
  client: WebClient;
}): Reader {
  return {
    channel: ({ cursor, latest, limit, oldest }) =>
      slack.readWith({
        channel,
        read: async () => {
          const page = await client.conversations.history({
            channel,
            limit,
            ...(cursor ? { cursor } : {}),
            ...(latest ? { inclusive: true, latest } : {}),
            ...(oldest ? { oldest } : {}),
          });
          return {
            nextCursor: page.response_metadata?.next_cursor || undefined,
            raw: (page.messages ?? []).reverse(),
          };
        },
      }),
    thread: (threadTs, { cursor, latest, limit, maxPages = 10, oldest }) =>
      slack.readWith({
        channel,
        read: () =>
          readReplies({
            channel,
            client,
            cursor,
            latest,
            oldest,
            pages: maxPages,
            pageSize: Math.min(limit, WINDOW_MAX_MESSAGES),
            threadTs,
            want: limit,
          }),
      }),
  };
}

const rawExtrasSchema = z.looseObject({
  reactions: z
    .array(
      z.looseObject({
        count: z.number().optional(),
        name: z.string(),
        users: z.array(z.string()).optional(),
      })
    )
    .optional(),
  reply_count: z.number().optional(),
});

/**
 * Who gave each reaction. Without it, asked who reacts with what, kyto named the
 * author of the message for every reaction on it (#323).
 */
export function describeReactions({
  nameOf,
  raw,
}: {
  nameOf: (userId: string) => string | undefined;
  raw: unknown;
}) {
  const reactions = rawExtrasSchema.safeParse(raw).data?.reactions ?? [];
  return reactions.map(({ count, name, users }) => {
    const people = (users ?? []).slice(0, REACTION_PEOPLE).map((userId) => {
      const known = nameOf(userId);
      return known ? `${known} (${userId})` : userId;
    });
    const total = count ?? people.length;
    return {
      count: total,
      emoji: name,
      // Slack may list fewer people than it counts; say so, never leave it out.
      givenBy:
        total > people.length
          ? [...people, `+${total - people.length} more`]
          : people,
    };
  });
}

/** How a message is given to the model. `cut` caps its text. */
export function shapeMessage({
  currentThreadId,
  cut,
  message,
}: {
  currentThreadId: string;
  cut?: number;
  message: Message;
}) {
  // The thread being answered is already in the prompt as live conversation;
  // only another conversation's pings are stale.
  const text =
    message.threadId === currentThreadId
      ? message.text
      : markStoredSelfMention(message.text);
  const reactions = describeReactions({
    nameOf: (userId) => slack.knownUserName(userId),
    raw: message.raw,
  });
  const replies = rawExtrasSchema.safeParse(message.raw).data?.reply_count;
  return {
    attachments: message.attachments.map((attachment) => ({
      id: attachment.id,
      mimeType: attachment.mimeType,
      name: attachment.name,
      type: attachment.type,
      url: attachment.url,
    })),
    author: {
      fullName: message.author.fullName,
      isBot: message.author.isBot,
      isMe: message.author.isMe,
      userId: message.author.userId,
      userName: message.author.userName,
    },
    dateSent: message.metadata.dateSent?.toISOString(),
    ...(message.metadata.edited ? { edited: true } : {}),
    id: message.id,
    ...(reactions.length > 0 ? { reactions } : {}),
    ...(replies ? { replyCount: replies } : {}),
    text:
      cut !== undefined && text.length > cut
        ? `${text.slice(0, cut)}… [+${text.length - cut} chars]`
        : text,
    threadId: message.threadId,
  };
}

export interface WindowFilter {
  /** Only this person's messages (a Slack user id). */
  from?: string;
  /** Only the N longest, longest first. */
  longest?: number;
}

/** The messages a filter keeps, as a short index: enough to pick one to read. */
export function indexMessages({
  filter: { from, longest },
  messages,
}: {
  filter: WindowFilter;
  messages: Message[];
}) {
  const matching = messages.filter(
    ({ author }) => !from || author.userId === from
  );
  const ranked = longest
    ? [...matching]
        .sort((a, b) => b.text.length - a.text.length)
        .slice(0, longest)
    : matching.slice(-INDEX_MAX);
  return {
    matched: matching.length,
    messages: ranked.map((message) => ({
      author: `${message.author.userName} (${message.author.userId})`,
      chars: message.text.length,
      dateSent: message.metadata.dateSent?.toISOString(),
      id: message.id,
      start: markStoredSelfMention(message.text.slice(0, INDEX_TEXT_CHARS)),
      threadId: message.threadId,
    })),
  };
}

/**
 * Everything a channel or a thread holds between two moments, in one call, with
 * how much of it was read. `filter` turns it into an index of what matches.
 */
export async function readWindow({
  channelId,
  currentThreadId,
  filter,
  includeThreads,
  latest,
  oldest,
  reader,
  threadTs,
}: {
  channelId: string;
  currentThreadId: string;
  filter: WindowFilter;
  includeThreads: boolean;
  latest?: string;
  oldest?: string;
  reader: Reader;
  threadTs?: string;
}) {
  const bounds = { latest, oldest };
  let read: Message[] = [];
  let cursor: string | undefined;
  if (threadTs) {
    const page = await reader.thread(threadTs, {
      ...bounds,
      limit: WINDOW_MAX_MESSAGES,
      maxPages: WINDOW_THREAD_PAGES,
    });
    read = page.messages;
    cursor = page.nextCursor;
  } else {
    do {
      // biome-ignore lint/performance/noAwaitInLoops: each page needs the cursor of the one before.
      const page = await reader.channel({
        ...bounds,
        cursor,
        limit: WINDOW_PAGE,
      });
      read = [...page.messages, ...read];
      cursor = page.nextCursor;
    } while (cursor && read.length < WINDOW_MAX_MESSAGES);
  }
  read.sort((a, b) => Number(a.id) - Number(b.id));
  const historyComplete = !cursor;
  const replyCount = (message: Message | undefined) =>
    rawExtrasSchema.safeParse(message?.raw).data?.reply_count ?? 0;
  const total = threadTs
    ? replyCount(read.find(({ id }) => id === threadTs)) + 1
    : undefined;

  const withReplies =
    includeThreads && !threadTs
      ? read.filter((root) => replyCount(root) > 0)
      : [];
  // Newest threads first: if the budget runs out, the recent ones are kept.
  const wanted = withReplies.slice(-WINDOW_MAX_THREADS);
  const replies = new Map<string, Message[]>();
  await mapConcurrent({
    items: wanted,
    limit: WINDOW_THREAD_CONCURRENCY,
    run: async (root) => {
      const thread = await reader
        .thread(root.id, { limit: WINDOW_THREAD_REPLIES })
        .catch(() => undefined);
      if (thread) {
        replies.set(
          root.id,
          thread.messages.filter((message) => message.id !== root.id)
        );
      }
    },
  });

  const all = read
    .flatMap((root) => [root, ...(replies.get(root.id) ?? [])])
    .filter((message) => !isHiddenFromBot(message));
  // A thread's first message comes back with every read of it, in the bounds
  // or not.
  const inside = threadTs
    ? read.filter(({ id }) => id !== threadTs || !oldest)
    : read;
  const covered = {
    from: inside[0]?.metadata.dateSent?.toISOString(),
    to: inside.at(-1)?.metadata.dateSent?.toISOString(),
  };
  const complete =
    historyComplete && (!includeThreads || replies.size === withReplies.length);
  const what = threadTs ? 'messages of the thread' : 'top-level messages';
  const scope = `${inside.length} ${what}${total ? ` (it has ${total})` : ''}, ${covered.from ?? 'none'} to ${covered.to ?? 'none'}${
    historyComplete
      ? ', all there is in that range'
      : `. STOPPED at the ${WINDOW_MAX_MESSAGES}-message cap: older ones in the range were not read (pass until: "${covered.from}" for those)`
  }.`;
  const threads =
    includeThreads && !threadTs
      ? ` Replies read for ${replies.size} of ${withReplies.length} threads${replies.size < withReplies.length ? ' (the newest ones)' : ''}.`
      : '';
  const base = { channelId, complete, covered, threadTs: threadTs ?? null };
  if (filter.from || filter.longest) {
    const index = indexMessages({ filter, messages: all });
    return {
      ...base,
      ...index,
      note: `Looked through ${scope}${threads} ${index.matched} match${index.messages.length < index.matched ? `; ${index.messages.length} shown` : ''}. Each is its first ${INDEX_TEXT_CHARS} characters: read one whole with channelId and threadTs = its id.`,
    };
  }
  return {
    ...base,
    messages: all.map((message) =>
      shapeMessage({ currentThreadId, cut: WINDOW_TEXT_MAX, message })
    ),
    note: `${scope}${threads}${threadTs || includeThreads ? '' : ' Thread replies not included (includeThreads: true adds them).'} Oldest first; texts cut at ${WINDOW_TEXT_MAX} characters.`,
  };
}
