import { WebClient } from '@slack/web-api';
import { tool } from 'ai';
import { z } from 'zod';
import { decodeThreadId } from '@/harness/thread-id';
import {
  parseSlackPermalink,
  toChatSlackChannelId,
  toRawSlackChannelId,
} from '@/lib/slack/ids';
import { askerSlackToken, slackAuthorizeUrl } from '@/lib/slack-oauth';
import { isHiddenFromBot } from '@/lib/utils/message';
import {
  askerReader,
  kytoReader,
  MESSAGE_TS,
  parseMoment,
  readWindow,
  shapeMessage,
  WINDOW_MAX_MESSAGES,
  WINDOW_MAX_THREADS,
} from './conversation-read';
import { rememberRepeatReads } from './repeat-reads';
import {
  assertReadableChannel,
  assertTagsAllowRead,
  dmSourceNote,
} from './utils';

// #296: one status table over 11 submissions took 28 calls, one per thread.
const MAX_BATCH_THREADS = 20;
// #204: a whole thread for an export, every page, in one call.
const MAX_ALL_MESSAGES = 2000;
const ALL_PAGES = 20;

const replyCountSchema = z.looseObject({ reply_count: z.number().optional() });

const readSchema = z.object({
  permalink: z
    .string()
    .optional()
    .describe(
      'A Slack message link (https://….slack.com/archives/C…/p…), pasted whole. Reads the thread that message is in; channelId and threadTs are then not needed. Prefer this to converting a link by hand.'
    ),
  channelId: z
    .string()
    .optional()
    .describe('The channel or DM id (C…, G…, D…).'),
  threadId: z
    .string()
    .optional()
    .describe(
      "kyto's thread id (`slack:C…:1791695940.351679`), or just the thread's ts."
    ),
  threadTs: z
    .string()
    .optional()
    .describe(
      "The thread's parent message ts, like 1791695940.351679. Omit to read the channel itself."
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(40)
    .describe(
      'How many messages, counted back from the NEWEST. Max 200: for a whole thread use `all`, for a time range `since`/`until`.'
    ),
  all: z
    .boolean()
    .optional()
    .describe(
      `A THREAD only: every message in it, all pages (up to ${MAX_ALL_MESSAGES}), for an export or a full count. limit is ignored.`
    ),
  after: z
    .string()
    .optional()
    .describe(
      "A message ts: only messages posted after it. To poll for replies to your own post, pass that post's ts: one call per check."
    ),
  since: z
    .string()
    .optional()
    .describe(
      `Everything since then, channel or thread, in this one call (up to ${WINDOW_MAX_MESSAGES} messages): "14d", "36h", "2w", a UTC date or time (2026-11-01, 2026-11-01T18:30) or a message ts. Says whether it got all of it, the range it covered, and a thread's total. For "how many", "who was before me" and "what happened today", instead of cursor-paging by hand.`
    ),
  until: z
    .string()
    .optional()
    .describe(
      'The end of that range, same formats (a bare date includes that day). Default: now. Works without `since`: the messages leading up to it.'
    ),
  from: z
    .string()
    .optional()
    .describe(
      `Only this person's messages (a Slack user id), as a short index: date, length and first words of each. Looks through the since/until range, else the newest ${WINDOW_MAX_MESSAGES} messages.`
    ),
  longest: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe(
      'Only the N longest messages, longest first, as that same index. With `from`: "what was that big prompt I sent".'
    ),
  includeThreads: z
    .boolean()
    .optional()
    .describe(
      `Channel range or index: also read the replies of the threads in it (up to ${WINDOW_MAX_THREADS} threads), each reply placed after its thread starter.`
    ),
  cursor: z
    .string()
    .optional()
    .describe(
      'The `nextCursor` from a previous readConversationHistory response, verbatim: the messages just OLDER than those. NOT a message ts: to start at a message, pass it as threadTs or permalink.'
    ),
});
type ReadArgs = z.infer<typeof readSchema>;

export function readConversationHistoryTool({
  askerUserId,
  asUserAccount = false,
  currentThreadId,
}: {
  askerUserId: string;
  /** This turn answers AS kyto's user account (its DMs above all). */
  asUserAccount?: boolean;
  currentThreadId: string;
}) {
  const readOne = async ({
    after,
    all,
    channelId,
    cursor,
    from,
    includeThreads,
    limit,
    longest,
    permalink,
    since,
    threadId,
    threadTs,
    until,
  }: ReadArgs) => {
    const link = permalink?.trim() ? parseSlackPermalink(permalink) : null;
    if (permalink?.trim() && !link) {
      throw new Error(
        `${permalink} is not a Slack message link (https://<workspace>.slack.com/archives/<CHANNEL>/p<digits>).`
      );
    }
    // gpt-6-luna fills every optional field, so an unused one arrives as "".
    const rawThreadId = threadId?.trim() || undefined;
    const decodedThread = rawThreadId?.startsWith('slack:')
      ? decodeThreadId(rawThreadId)
      : undefined;
    // A bare ts in `threadId` was ignored, so the read fell through to the
    // CHANNEL's newest 40 messages and the model answered from unrelated
    // posts with no error (#367). A ts means that thread; anything else is
    // refused rather than guessed.
    const bareThreadTs =
      rawThreadId && MESSAGE_TS.test(rawThreadId) ? rawThreadId : undefined;
    if (rawThreadId && !(decodedThread || bareThreadTs)) {
      throw new Error(
        `threadId must be kyto's thread id (slack:C…:1791695940.351679) or a message ts, not ${rawThreadId}. For a link, pass it whole as permalink.`
      );
    }
    if (threadTs?.trim() && !MESSAGE_TS.test(threadTs.trim())) {
      throw new Error(
        `threadTs must be a message ts like 1791695940.351679, not ${threadTs.trim()}. For a link, pass it whole as permalink.`
      );
    }
    // The model sent only {limit, after} twice in one turn, the thread it
    // meant in context but never named (#56): nothing named means THIS
    // thread (or, with just a threadTs, this channel).
    const current = decodeThreadId(currentThreadId);
    const named = Boolean(link || channelId || decodedThread);
    const range = Boolean(since?.trim() || until?.trim());
    const author = from
      ?.trim()
      .replace(/^<@(?<userId>[A-Z0-9]+)(?:\|[^>]*)?>$/u, '$1');
    const resolvedChannelId =
      link?.channelId ||
      channelId ||
      (decodedThread ? `slack:${decodedThread.channel}` : undefined) ||
      `slack:${current.channel}`;
    const resolvedThreadTs =
      link?.threadTs ||
      threadTs?.trim() ||
      bareThreadTs ||
      decodedThread?.threadTs ||
      (named || range || author || longest ? undefined : current.threadTs) ||
      undefined;
    // A message ts passed as the cursor came back `invalid_cursor` four times
    // in one turn, each a 3-4s round trip, and the model kept guessing (#65).
    if (cursor && MESSAGE_TS.test(cursor)) {
      throw new Error(
        `cursor ${cursor} is a message timestamp, not a pagination cursor. Pass the nextCursor from the previous response, or omit cursor and pass the thread's ts as threadTs to start from its first page.`
      );
    }

    if (after?.trim() && !MESSAGE_TS.test(after.trim())) {
      throw new Error(
        `after must be a message ts like 1791695940.351679, not ${after.trim()}.`
      );
    }
    const oldest =
      after?.trim() ||
      (since?.trim() ? parseMoment({ value: since }) : undefined);
    const latest = until?.trim()
      ? parseMoment({ end: true, value: until })
      : undefined;

    const chatChannelId = toChatSlackChannelId(resolvedChannelId);
    const dmNote = await dmSourceNote({
      channelIds: [toRawSlackChannelId(chatChannelId)],
      currentThreadId,
    });
    const dmSource = dmNote ? { dmSource: dmNote } : {};

    await assertTagsAllowRead({
      channelId: chatChannelId,
      currentThreadId,
      threadTs: resolvedThreadTs,
    });
    const refusal = await assertReadableChannel(chatChannelId, {
      askerUserId,
      currentThreadId,
    }).then(
      () => undefined,
      (error: unknown) => error
    );
    // A turn answering AS the user account, in a conversation only that
    // account is in (a DM to it): every read went out with the app's token
    // and came back channel_not_found, so kyto answered "does this do
    // anything" blind (#355). The account may read back THIS conversation,
    // the one it was pinged in and the asker is in, and nothing else.
    const accountRead =
      Boolean(refusal) &&
      asUserAccount &&
      toRawSlackChannelId(chatChannelId) === current.channel;
    let reader = kytoReader({
      asUserAccount: accountRead,
      channelId: chatChannelId,
    });
    if (refusal && !accountRead) {
      // kyto's bot can't read it (a DM, or a private channel it isn't in —
      // or one the asker isn't in). The asker's OWN token can read exactly
      // the conversations they are in, so asking for one of theirs is the
      // consent (owner's call 2026-10-05: no click per read).
      const token = await askerSlackToken(askerUserId);
      if (!token) {
        const connect = slackAuthorizeUrl(askerUserId);
        throw new Error(
          connect
            ? `kyto's bot can't read that conversation (a DM, or a private channel kyto isn't in), so reading its history won't work. To find something in it, use searchSlack with \`in:<#${toRawSlackChannelId(chatChannelId)}>\` and the words: it searches with the asker's own access, so it covers the private channels they are in. To read it in full, they can connect their own Slack account: ${connect}`
            : String(refusal instanceof Error ? refusal.message : refusal)
        );
      }
      reader = askerReader({
        channel: toRawSlackChannelId(chatChannelId),
        // A timeout, as the shared clients have (harness/harness.ts): the
        // default is none.
        client: new WebClient(token, { timeout: 30_000 }),
      });
    }
    const readAs =
      refusal && !accountRead
        ? { readAs: 'the asker (their own Slack account)' }
        : {};

    if (range || author || longest) {
      return {
        ...(await readWindow({
          channelId: chatChannelId,
          currentThreadId,
          filter: { from: author || undefined, longest },
          includeThreads: Boolean(includeThreads),
          latest,
          oldest,
          reader,
          threadTs: resolvedThreadTs,
        })),
        ...readAs,
        ...dmSource,
      };
    }

    // `all` walks the thread's pages in one fetch, bounded by
    // MAX_ALL_MESSAGES.
    const result = await (resolvedThreadTs
      ? reader.thread(resolvedThreadTs, {
          cursor,
          limit: all ? MAX_ALL_MESSAGES : limit,
          ...(all ? { maxPages: ALL_PAGES } : {}),
          oldest,
        })
      : reader.channel({ cursor, limit, oldest })
    ).catch((error: unknown) => {
      if (String(error).includes('invalid_cursor')) {
        throw new Error(
          'invalid_cursor: a cursor is only valid as the exact nextCursor of the previous response for the SAME channel/thread. Omit it to start from the first page again.'
        );
      }
      // A bare thread_not_found read as "that thread is gone"; it is almost
      // always a channel or ts copied wrong from a link.
      if (String(error).includes('thread_not_found') && !link) {
        throw new Error(
          `No message ${resolvedThreadTs} in ${chatChannelId}. If this came from a link, pass the whole link as \`permalink\` instead of copying the channel and ts out of it.`
        );
      }
      throw error;
    });

    // What part of the thread this is, always: a slice given without saying so
    // was counted as the whole of it (#309).
    const root = result.messages.find(({ id }) => id === resolvedThreadTs);
    const total = replyCountSchema.safeParse(root?.raw).data?.reply_count;
    const ofTotal = total === undefined ? '' : ` of ${total + 1}`;
    const where = resolvedThreadTs
      ? `${result.messages.length}${ofTotal} messages of the thread, its first one included`
      : `${result.messages.length} messages`;
    let part = cursor ? 'the ones just before the cursor' : 'the newest';
    if (oldest) {
      part = result.nextCursor
        ? 'the newest after that ts, NOT all of them'
        : 'everything after that ts';
    } else if (!(result.nextCursor || cursor)) {
      part = 'all there is';
    }

    return {
      channelId: chatChannelId,
      ...(all ? { complete: !result.nextCursor } : {}),
      // `##`, `;;` and `aside ##` messages are never context (RFC i, 2i).
      messages: result.messages
        .filter((message) => !isHiddenFromBot(message))
        .map((message) => shapeMessage({ currentThreadId, message })),
      nextCursor: result.nextCursor,
      note: `${where}: ${part}. Oldest first.${result.nextCursor ? ' Older ones: pass nextCursor.' : ''}`,
      threadTs: resolvedThreadTs ?? null,
      ...readAs,
      ...dmSource,
    };
  };

  return tool({
    description:
      "Read channel history or thread replies. The current conversation is always readable. Another private channel, DM or group DM (including the person's DMs with other people or apps) is read with THEIR OWN connected Slack account, so it works for any conversation they are in once they have connected one (the error links them to it otherwise). Reading 3+ threads? Pass them all in `threads`, one call.",
    inputSchema: readSchema.extend({
      threads: z
        .array(
          readSchema.pick({
            channelId: true,
            limit: true,
            permalink: true,
            threadTs: true,
          })
        )
        .min(1)
        .max(MAX_BATCH_THREADS)
        .optional()
        .describe(
          `Several threads at once (up to ${MAX_BATCH_THREADS}), each a permalink or channelId+threadTs: one call instead of one per thread, e.g. for a status table over many submissions. The other fields are ignored when this is given.`
        ),
    }),
    execute: rememberRepeatReads(async (input) => {
      if (!input.threads?.length) {
        return readOne(input);
      }
      const results = await Promise.all(
        input.threads.map(async (one) => {
          try {
            return await readOne(one);
          } catch (error) {
            return {
              channelId: one.channelId,
              error: error instanceof Error ? error.message : String(error),
              permalink: one.permalink,
              threadTs: one.threadTs,
            };
          }
        })
      );
      return { results };
    }),
  });
}
