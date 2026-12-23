import type { Logger } from '@repo/logging/logger';
import { WebClient } from '@slack/web-api';
import { z } from 'zod';
import { isSlackFileHost } from './file-host';
import { mrkdwnToMarkdown } from './markdown';
import { createStreamFilter, filterOutboundDeep } from './outbound';
import { cannotPostCode, cannotPostNote, threadGoneCode } from './post-refusal';
import { ThreadCache } from './thread-cache';
import type { Author, Message, MessageAttachment, StreamChunk } from './types';
import { hasUnderline, splitUnderlines } from './underline';
import { UserAccountGateway } from './user-gateway';

// A Slack Web API failure carries Slack's own error code here.
const slackErrorSchema = z.looseObject({
  data: z.looseObject({ error: z.string().optional() }).optional(),
});

// Raw Slack message event fields the harness reads.
export interface RawSlackMessage {
  bot_id?: string;
  channel?: string;
  channel_type?: string;
  files?: RawSlackFile[];
  subtype?: string;
  team?: string;
  text?: string;
  thread_ts?: string;
  ts?: string;
  user?: string;
  [key: string]: unknown;
}

interface RawSlackFile {
  id?: string;
  mimetype?: string;
  name?: string;
  size?: number;
  url_private?: string;
}

const USER_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const USER_CACHE_MAX = 20_000;
const FAILED_USER_RETRY_MS = 60 * 1000;
// Per attempt. A 1000-message history page answers in a second or two; a call
// still waiting after this is hung, and the client's retries take over.
const SLACK_CALL_TIMEOUT_MS = 30_000;

/** A message one of kyto's identities just posted. */
export interface PostedMessage {
  channel: string;
  identity: 'account' | 'app';
  ts: string;
}

// Called for every message kyto posts, whichever of the ~25 call sites posted
// it: the app installs it at boot (lib/message-origins) to record why each
// message exists, for the "Get info" shortcut. The harness must not import app
// code, so it is handed a function.
let postObserver: ((post: PostedMessage) => void) | undefined;

export function setPostObserver(next: (post: PostedMessage) => void): void {
  postObserver = next;
}

const postedSchema = z.object({ channel: z.string(), ts: z.string() });

// The methods that create a visible message and answer with its ts.
const POSTING_METHODS = new Set(['chat.postMessage', 'chat.startStream']);

/** Reports each message `client` posts to the post observer. */
function observePosts({
  client,
  identity,
}: {
  client: WebClient;
  identity: 'account' | 'app';
}): void {
  const report = ({
    method,
    options,
    result,
  }: {
    method: string;
    options: unknown;
    result: unknown;
  }) => {
    if (!(POSTING_METHODS.has(method) && postObserver)) {
      return;
    }
    // The answer has the channel; fall back to the request's.
    const request = z.looseObject({ channel: z.string() }).safeParse(options);
    const posted = postedSchema.safeParse({
      ...(request.success ? { channel: request.data.channel } : {}),
      ...z.looseObject({}).parse(result),
    });
    if (posted.success) {
      postObserver({ ...posted.data, identity });
    }
  };
  const call = client.apiCall.bind(client);
  client.apiCall = async (method, options) => {
    const result = await call(method, options);
    report({ method, options, result });
    return result;
  };
  // The SDK binds `chat.postMessage` & co. to the ORIGINAL apiCall when the
  // client is built, so the override above never sees them: wrap them too.
  // Missing this recorded nothing at all for the "Get info" shortcut.
  const postMessage = client.chat.postMessage;
  client.chat.postMessage = async (options) => {
    const result = await postMessage(options);
    report({ method: 'chat.postMessage', options, result });
    return result;
  };
  const startStream = client.chat.startStream;
  client.chat.startStream = async (options) => {
    const result = await startStream(options);
    report({ method: 'chat.startStream', options, result });
    return result;
  };
}

// Slack's own ceiling on `limit` for the conversations.* read methods. Asking
// for more is not an error, it just silently returns fewer — so paging a long
// thread with a bigger number costs the same calls and looks like it worked.
const SLACK_MAX_PAGE = 1000;
const MS_PER_SECOND = 1000;
const SECONDS_PER_DAY = 86_400;
// The page budget of a thread refresh, the same as the prompt's own read.
const CACHED_THREAD_MAX_PAGES = 20;
const SLACK_FILE_HOST = 'files.slack.com';
// How often the typing indicator is re-sent; Slack's lasts a few seconds.
const TYPING_PULSE_MS = 3000;

// Slack keeps a single native stream (chat.startStream → appendStream) open only
// ~5 minutes; past that the stream expires and further appends are dropped. A
// turn that runs a long stretch of tools would otherwise have its live plan card
// die mid-render. So we proactively rotate to a FRESH streamer (a new plan
// message) a little before the limit — a new card is exactly the desired outcome
// here. Task cards from the old stream are finalized as-is when it stops.
const STREAM_ROTATE_MS = 4.5 * 60 * 1000;
const STREAM_EXPIRED = 'message_not_in_streaming_state';
// Slack's answer when a streamed message can hold no more: a long tool-only run
// piles every card into one message (#93 hit it at ~25 cards).
const MESSAGE_FULL = 'msg_too_long';
// Reply text one streamed message is given before the rest goes to a new one.
// Slack takes ~12k chars of markdown; lib/agent/reply cuts at 10k, but only
// between releases, so one long run with no newline went out as a single 32k
// append and failed the turn after its text had started (#106).
const MESSAGE_TEXT_CHARS = 11_000;
// What a card takes of that room, measured against Slack on 2026-12-23: about
// 160 for the card itself, 50-58 for each line break and 6 for each character
// outside ASCII. Counted as JSON length, a build log's card looked a third of
// its real size, so messages filled up and were refused (`msg_too_long`).
const CARD_BASE_COST = 170;
const LINE_BREAK_COST = 58;
const NON_ASCII_COST = 6;
// Slack keeps the first 50 unique cards of a streamed message and silently
// drops the rest (measured 2026-12-22: 60 sent, 50 kept, no error). The
// message's last slot is one card left open, counting the steps that didn't
// fit, instead of cutting a new message (owner's call 2026-12-22: one long
// turn showed as three "Thinking completed" messages, read as three thoughts).
const MESSAGE_MAX_CARDS = 50;
const MORE_STEPS_CARD_ID = 'kyto-more-steps';
// A posted (non-streamed) plan is one message's blocks, kept as before.
const PLAIN_MAX_CARDS = 45;
const SHRUNK_TITLE_CHARS = 200;
const SHRUNK_BODY_CHARS = 1500;
// A refused stream's reply is posted and then edited: one edit round per this
// long at most, as chat.update is rate-limited.
const PLAIN_EDIT_MS = 2000;
// A posted plan holds up to PLAIN_MAX_CARDS cards in one message's limits.
const PLAIN_CARD_BODY_CHARS = 500;

function textCost(text: string): number {
  let cost = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 10) {
      cost += LINE_BREAK_COST;
    } else {
      cost += code > 127 ? NON_ASCII_COST : 1;
    }
  }
  return cost;
}

/** How much of a message's room a chunk takes once it also holds reply text. */
function chunkCost(chunk: StreamChunk): number {
  return chunk.type === 'task_update'
    ? CARD_BASE_COST +
        textCost(chunk.title) +
        textCost(chunk.details ?? '') +
        textCost(chunk.output ?? '')
    : textCost(JSON.stringify(chunk));
}

/** A card cut down to fit a message on its own. */
function shrinkChunk(
  chunk: Extract<StreamChunk, { type: 'task_update' }>
): StreamChunk {
  return {
    ...chunk,
    title: cut(chunk.title, SHRUNK_TITLE_CHARS),
    ...(chunk.details === undefined
      ? {}
      : { details: cut(chunk.details, SHRUNK_BODY_CHARS) }),
    ...(chunk.output === undefined
      ? {}
      : { output: cut(chunk.output, SHRUNK_BODY_CHARS) }),
  };
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// Recursively pull readable text out of a Slack rich-text node (table cells are
// rich_text blocks). Collects `text`, link labels/urls, and recurses into
// `elements`. Kept tolerant of unknown shapes since the payload is untyped.
function richTextPlain(node: unknown): string {
  if (typeof node === 'string') {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map(richTextPlain).join('');
  }
  if (node && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (Array.isArray(record.elements)) {
      return record.elements.map(richTextPlain).join('');
    }
    if (typeof record.text === 'string') {
      return record.text;
    }
    if (typeof record.url === 'string') {
      return record.url;
    }
  }
  return '';
}

// Gather every block from a message: top-level `blocks` PLUS each attachment's
// `blocks`. A pasted table arrives as a `table` block inside `attachments[]`,
// not in the top-level `blocks`, so both must be scanned.
function collectBlocks(event: RawSlackMessage): unknown[] {
  const blocks: unknown[] = Array.isArray(event.blocks)
    ? [...event.blocks]
    : [];
  const attachments = (event as { attachments?: unknown }).attachments;
  if (Array.isArray(attachments)) {
    for (const attachment of attachments) {
      const nested = (attachment as { blocks?: unknown } | null)?.blocks;
      if (Array.isArray(nested)) {
        blocks.push(...nested);
      }
    }
  }
  return blocks;
}

// A bot/app card (GitHub, CI, a deploy bot, …) carries its content in secondary
// `attachments[]` — pretext/title/text, or a plain `fallback` summary — never in
// `event.text`. Without this a card reads as an EMPTY message, which is what sent
// a "what did it post?" question down a slow Slack-browser detour (#146); the
// read-only API already returns these fields.
function extractCardText(event: RawSlackMessage): string | undefined {
  const attachments = (event as { attachments?: unknown }).attachments;
  if (!Array.isArray(attachments)) {
    return;
  }
  const cards: string[] = [];
  for (const attachment of attachments) {
    const card = attachment as Record<string, unknown> | null;
    if (!card) {
      continue;
    }
    const pieces = [card.pretext, card.title, card.text].filter(
      (piece): piece is string =>
        typeof piece === 'string' && piece.trim() !== ''
    );
    const fallback = typeof card.fallback === 'string' ? card.fallback : '';
    const raw = pieces.length > 0 ? pieces.join('\n') : fallback;
    const rendered = mrkdwnToMarkdown(raw).trim();
    if (rendered) {
      cards.push(rendered);
    }
  }
  return cards.length > 0 ? cards.join('\n\n') : undefined;
}

// Render any Slack `table` blocks in a message as markdown tables. Table content
// lives only in these blocks (never in `event.text`), so without this kyto is
// blind to pasted/posted tables.
function extractTables(event: RawSlackMessage): string | undefined {
  const blocks = collectBlocks(event);
  if (blocks.length === 0) {
    return;
  }
  const tables: string[] = [];
  for (const block of blocks) {
    const record = block as Record<string, unknown> | null;
    if (!(record && record.type === 'table' && Array.isArray(record.rows))) {
      continue;
    }
    const rows = record.rows
      .map((row) => {
        const cells = Array.isArray(row) ? row : [];
        return `| ${cells.map((cell) => richTextPlain(cell).replace(/\s+/g, ' ').trim() || ' ').join(' | ')} |`;
      })
      .filter((line) => line.replace(/[|\s]/g, '').length > 0);
    if (rows.length === 0) {
      continue;
    }
    // Insert a markdown header separator after the first row so it renders as a
    // real table (Slack tables treat the first row as the header).
    const columnCount = (rows[0]?.match(/\|/g)?.length ?? 2) - 1;
    const separator = `| ${Array.from({ length: columnCount }, () => '---').join(' | ')} |`;
    tables.push([rows[0], separator, ...rows.slice(1)].join('\n'));
  }
  return tables.length > 0 ? tables.join('\n\n') : undefined;
}

/**
 * Thin, fully-owned Slack Web API facade: thread id codec, message
 * construction, posting/fetching, reactions, assistant status, and native
 * streaming. Replaces @chat-adapter/slack.
 */
/** Slack wants `thumbsup`, not `:thumbsup:` — models write it with the colons
 * and every such reaction failed with `invalid_name`. */
export function reactionName(name: string): string {
  return name.trim().replace(/^:+|:+$/g, '');
}

// ChatStreamer's text buffer size: fewer appendStream calls for the same text.
const STREAM_BUFFER_CHARS = 256;
const LEADING_BLANK_LINES = /^(?:[ \t]*\n)+/;
const TRAILING_WHITESPACE = /\s+$/;
// The plain-text twin of a refused stream's fallback post, for notifications.
const NOTIFICATION_TEXT_CHARS = 3000;
const startedStreamSchema = z.looseObject({ ts: z.string() });

/**
 * `chatStream` at a channel's TOP level, which Slack allows only in a code
 * channel. The SDK's streamer insists on a `thread_ts` (its types do, even in
 * v8), so this speaks chat.startStream/appendStream/stopStream itself, the
 * same way and with the same text buffer.
 */
class TopLevelStreamer {
  private readonly args: { channel: string } & Record<string, unknown>;
  private buffer = '';
  private readonly client: WebClient;
  private readonly logger: Logger;
  // Slack refused to start the stream: what would have gone in it is dropped,
  // not thrown — it holds only the plan's task cards (the reply itself is
  // posted on its own), and those are not worth failing the turn over.
  private refused = false;
  private streamTs: string | undefined;

  constructor({
    args,
    client,
    logger,
  }: {
    args: { channel: string } & Record<string, unknown>;
    client: WebClient;
    logger: Logger;
  }) {
    this.args = args;
    this.client = client;
    this.logger = logger;
  }

  get ts(): string | undefined {
    return this.streamTs;
  }

  async append({
    chunks,
    markdown_text,
  }: {
    chunks?: unknown[];
    markdown_text?: string;
  }): Promise<void> {
    if (markdown_text) {
      this.buffer += markdown_text;
    }
    if (chunks || this.buffer.length >= STREAM_BUFFER_CHARS) {
      await this.flush(chunks);
    }
  }

  async stop({ blocks }: { blocks?: unknown[] } = {}): Promise<void> {
    if (!this.streamTs) {
      await this.flush();
    }
    if (this.refused || !this.streamTs) {
      return;
    }
    await this.client.apiCall('chat.stopStream', {
      ...(blocks ? { blocks } : {}),
      channel: this.args.channel,
      chunks: this.takeBuffer(),
      ts: this.streamTs,
    });
  }

  private takeBuffer(): unknown[] {
    const text = this.buffer;
    this.buffer = '';
    return text ? [{ text, type: 'markdown_text' }] : [];
  }

  private async flush(chunks: unknown[] = []): Promise<void> {
    const all = [...this.takeBuffer(), ...chunks];
    if (this.refused || all.length === 0) {
      return;
    }
    if (this.streamTs) {
      await this.client.apiCall('chat.appendStream', {
        channel: this.args.channel,
        chunks: all,
        ts: this.streamTs,
      });
      return;
    }
    try {
      const started = await this.client.apiCall('chat.startStream', {
        ...this.args,
        chunks: all,
      });
      this.streamTs = startedStreamSchema.parse(started).ts;
    } catch (error) {
      this.refused = true;
      this.logger.warn(
        { channel: this.args.channel, err: error },
        '[harness] top-level stream refused; dropping its cards'
      );
    }
  }
}

export class SlackHarness {
  readonly webClient: WebClient;
  botUserId: string | undefined;
  /** kyto's own `B…` bot id — a post made with a custom name/icon can arrive
   * as a `bot_message` carrying only this, not the user id. */
  botId: string | undefined;
  teamId: string | undefined;
  // The workspace's own URL (`https://<domain>.slack.com/`), from auth.test.
  teamUrl: string | undefined;
  /**
   * A channel that is ONE conversation (a native code channel,
   * lib/code-channels): its top-level messages share the channel-level thread
   * id `slack:C…` instead of each rooting a thread. Set by lib/chat; must be
   * synchronous, as messages are built synchronously.
   */
  isChannelConversation: (channel: string) => boolean = () => false;
  /** The `U…` id of kyto's own Slack USER account, when its session is set.
   * Its posts are kyto's too — a human-looking message from it must never be
   * answered, or kyto replies to itself (every message in a code channel is). */
  userAccountId: string | undefined;
  /** kyto's user-account session. Reached only through
   * `requireUserAccountClient`, whose only callers are `ThreadHandle.post`
   * with `fromUserAccount`, `KytoBot.openUserAccountDM`, and reading back the
   * thread that account was pinged in (`fetchMessages` with `asUserAccount`,
   * the in-flight resume's refetch), features/channel-pairing (listing
   * its channels, inviting the app/owner), and pins/unpins with
   * `as: 'account'` — keep it that way,
   * so nothing grows into a general "call Slack as that account" path. */
  private readonly userAccountClient: WebClient | undefined;
  /** The session's websocket: the typing indicator, and hearing the account's channels (user-gateway). */
  private readonly userAccountGateway: UserAccountGateway | undefined;
  /** The same session as request headers, for `url_private` file downloads. */
  private readonly userAccountHeaders: Record<string, string> | undefined;
  private readonly logger: Logger;
  /** Threads the prompt read, kept current by message events (thread-cache). */
  readonly threadCache = new ThreadCache();
  private readonly userCache = new Map<
    string,
    { at: number; author: Author }
  >();
  private readonly userLookups = new Map<string, Promise<Author>>();

  constructor({
    botToken,
    logger,
    userAccount,
  }: {
    botToken: string;
    logger: Logger;
    /** An `xoxc-` token and its `d` cookie (bare value or `d=…` header). */
    userAccount?: { cookie: string; token: string };
  }) {
    // The library's default is no timeout at all: one Slack call that hangs
    // holds its turn with no ceiling. Each retry gets its own 30 s. A big
    // upload doesn't go through these (thread.ts posts the bytes with fetch);
    // submitEmoji's filesUploadV2 does, but an emoji is at most 128 KB.
    this.webClient = new WebClient(botToken, {
      timeout: SLACK_CALL_TIMEOUT_MS,
    });
    const cookie = userAccount?.cookie.includes('=')
      ? userAccount.cookie
      : `d=${userAccount?.cookie}`;
    this.userAccountClient = userAccount
      ? new WebClient(userAccount.token, {
          headers: { Cookie: cookie },
          timeout: SLACK_CALL_TIMEOUT_MS,
        })
      : undefined;
    observePosts({ client: this.webClient, identity: 'app' });
    if (this.userAccountClient) {
      observePosts({ client: this.userAccountClient, identity: 'account' });
    }
    this.userAccountGateway = userAccount
      ? new UserAccountGateway({ cookie, logger, token: userAccount.token })
      : undefined;
    this.userAccountHeaders = userAccount
      ? { Authorization: `Bearer ${userAccount.token}`, Cookie: cookie }
      : undefined;
    this.logger = logger;
  }

  async connectIdentity(): Promise<void> {
    const auth = await this.webClient.auth.test();
    this.botUserId = auth.user_id ?? undefined;
    this.botId = auth.bot_id ?? undefined;
    this.teamId = auth.team_id ?? undefined;
    this.teamUrl = auth.url ?? undefined;
    if (!this.userAccountClient) {
      return;
    }
    // A logged-out session must not stop kyto booting: posting from the user
    // account then fails with Slack's own error, and everything else works.
    try {
      const self = await this.userAccountClient.auth.test();
      this.userAccountId = self.user_id ?? undefined;
      this.logger.info(
        { userAccountId: this.userAccountId },
        '[harness] kyto user-account session ok'
      );
    } catch (error) {
      this.logger.warn(
        { err: error },
        '[harness] kyto user-account session rejected; re-copy it'
      );
    }
  }

  /**
   * Show "kyto is typing…" as the USER account in a thread until the returned
   * stop is called. Slack drops the indicator a few seconds after each pulse
   * (and when the account posts), so it is re-sent while the work goes on.
   */
  startUserAccountTyping(threadId: string): () => void {
    const gateway = this.userAccountGateway;
    if (!gateway) {
      return () => undefined;
    }
    const { channel, threadTs } = this.decodeThreadId(threadId);
    const pulse = () =>
      gateway.typing({ channel, threadTs: threadTs || undefined });
    pulse();
    const timer = setInterval(pulse, TYPING_PULSE_MS);
    return () => clearInterval(timer);
  }

  /**
   * Hear every event the account's own Slack client would, for good. False
   * when no session is configured.
   */
  listenAsUserAccount(
    onEvent: (event: Record<string, unknown>) => void
  ): boolean {
    if (!this.userAccountGateway) {
      return false;
    }
    this.userAccountGateway.listen(onEvent);
    return true;
  }

  /** The user-account client, or a clear error when no session is set. */
  /**
   * What downloads a file as kyto's user account. The session is a whole
   * account, so only ever for Slack's own file host.
   */
  userAccountFileHeaders(url: string): Record<string, string> {
    if (!this.userAccountHeaders) {
      throw new Error("kyto's user-account session is not configured.");
    }
    if (new URL(url).hostname !== SLACK_FILE_HOST) {
      throw new Error(`Not a Slack file: ${url}`);
    }
    return this.userAccountHeaders;
  }

  requireUserAccountClient(): WebClient {
    if (!this.userAccountClient) {
      throw new Error("kyto's user-account session is not configured.");
    }
    return this.userAccountClient;
  }

  // ── Thread ids ──────────────────────────────────────────────────────────

  encodeThreadId({
    channel,
    threadTs,
  }: {
    channel: string;
    threadTs: string;
  }): string {
    return threadTs ? `slack:${channel}:${threadTs}` : `slack:${channel}`;
  }

  decodeThreadId(threadId: string): { channel: string; threadTs: string } {
    const [, channel = '', threadTs = ''] = threadId.split(':');
    return { channel, threadTs };
  }

  channelIdFromThreadId(threadId: string): string {
    return `slack:${this.decodeThreadId(threadId).channel}`;
  }

  isDM(threadId: string): boolean {
    return this.decodeThreadId(threadId).channel.startsWith('D');
  }

  // ── Messages ────────────────────────────────────────────────────────────

  buildMessage(event: RawSlackMessage, author: Author): Message {
    const channel = event.channel ?? '';
    const ts = event.ts ?? '';
    // Every message threads: a top-level message roots its own thread (this is
    // the DM-threading behavior the old adapter needed a patch for) — except in
    // a channel that is one conversation, where a top-level message (or the
    // root of a thread, read back from history) belongs to the channel.
    const isRoot = !event.thread_ts || event.thread_ts === ts;
    const threadTs =
      isRoot && this.isChannelConversation(channel)
        ? ''
        : event.thread_ts || ts;
    const text = event.text ?? '';
    // Slack renders tables (and some rich content) as `table` blocks whose text
    // is NOT in `event.text`, so the model would otherwise be blind to them.
    // Extract any table blocks into markdown and append so kyto can read them.
    const extra = [extractTables(event), extractCardText(event)]
      .filter((part): part is string => Boolean(part))
      .join('\n\n');
    const body = extra
      ? `${mrkdwnToMarkdown(text)}\n\n${extra}`.trim()
      : mrkdwnToMarkdown(text);
    return {
      attachments: this.buildAttachments(event.files ?? []),
      author,
      id: ts,
      isMention: this.botUserId ? text.includes(`<@${this.botUserId}>`) : false,
      metadata: {
        dateSent: ts ? new Date(Number.parseFloat(ts) * 1000) : undefined,
        edited: Boolean(event.edited),
      },
      raw: event as Record<string, unknown>,
      text: body,
      threadId: this.encodeThreadId({ channel, threadTs }),
    };
  }

  private buildAttachments(files: RawSlackFile[]): MessageAttachment[] {
    return files.flatMap((file) => {
      const url = file.url_private;
      if (!url) {
        return [];
      }
      return [
        {
          fetchData: () => this.downloadFile(url),
          id: file.id,
          mimeType: file.mimetype,
          name: file.name,
          size: file.size,
          type: file.mimetype?.startsWith('image/') ? 'image' : 'file',
          url,
        },
      ];
    });
  }

  private async downloadFile(url: string): Promise<Uint8Array | null> {
    // The URL comes from the event payload, but the bot token still goes only
    // to a Slack host — the same rule getFile enforces.
    if (!isSlackFileHost(url)) {
      return null;
    }
    const asBot = await this.fetchFile({
      headers: { Authorization: `Bearer ${this.webClient.token ?? ''}` },
      url,
    });
    if (asBot || !this.userAccountHeaders) {
      return asBot;
    }
    // A file posted where only kyto's user account is (its DMs): the bot token
    // gets Slack's sign-in page.
    if (new URL(url).hostname !== SLACK_FILE_HOST) {
      return null;
    }
    return await this.fetchFile({
      headers: this.userAccountFileHeaders(url),
      url,
    });
  }

  private async fetchFile({
    headers,
    url,
  }: {
    headers: Record<string, string>;
    url: string;
  }): Promise<Uint8Array | null> {
    try {
      const response = await fetch(url, {
        headers,
        // Unbounded, a stalled file host stalled the whole turn before the
        // model was ever called.
        signal: AbortSignal.timeout(30_000),
      });
      // A token that can't see the file is answered 200 with an HTML page.
      if (
        !response.ok ||
        response.headers.get('content-type')?.startsWith('text/html')
      ) {
        return null;
      }
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      this.logger.warn({ err: error, url }, '[harness] file download failed');
      return null;
    }
  }

  getUser(userId: string): Promise<Author> {
    const cached = this.userCache.get(userId);
    if (cached && Date.now() - cached.at < USER_CACHE_TTL_MS) {
      return Promise.resolve(cached.author);
    }
    // One lookup per user at a time: hydrating a thread asks for the same
    // author once per message, all at once, which hit users.info's rate limit.
    const inFlight = this.userLookups.get(userId);
    if (inFlight) {
      return inFlight;
    }
    const lookup = this.lookUpUser(userId).finally(() => {
      this.userLookups.delete(userId);
    });
    this.userLookups.set(userId, lookup);
    return lookup;
  }

  /** A name already looked up, never a request: for lists of many people. */
  knownUserName(userId: string): string | undefined {
    const name = this.userCache.get(userId)?.author.userName;
    return name === userId ? undefined : name;
  }

  /** People already looked up whose name contains `query`. */
  knownUsers(
    query: string
  ): { displayName: string; realName?: string; userId: string }[] {
    return [...this.userCache.values()]
      .map(({ author }) => author)
      .filter(({ fullName, userName }) =>
        `${userName}\n${fullName ?? ''}`.toLowerCase().includes(query)
      )
      .map(({ fullName, userId, userName }) => ({
        displayName: userName,
        realName: fullName,
        userId,
      }));
  }

  private async lookUpUser(userId: string): Promise<Author> {
    let author: Author = {
      isMe: userId === this.botUserId || userId === this.userAccountId,
      userId,
      userName: userId,
    };
    try {
      const { user } = await this.webClient.users.info({ user: userId });
      author = {
        fullName: user?.profile?.real_name || user?.real_name || undefined,
        isBot: user?.is_bot,
        isMe: userId === this.botUserId || userId === this.userAccountId,
        // Slack carries pronouns on the profile when the user has set them.
        // Rendered inline wherever the user is named, so kyto never guesses.
        pronouns: user?.profile?.pronouns || undefined,
        timezone: user?.tz || undefined,
        title: user?.profile?.title || undefined,
        userId,
        // Slack's own order: display name, else real name. `name` is the
        // handle — a bot's is often `june2` while it shows as "June".
        userName:
          user?.profile?.display_name ||
          user?.profile?.real_name ||
          user?.real_name ||
          user?.name ||
          userId,
      };
    } catch (error) {
      this.logger.warn({ err: error, userId }, '[harness] users.info failed');
      // The fallback is NOT cached for the full TTL: it says isBot undefined,
      // and a bot read as a human for six hours skips the bot-loop gates.
      this.userCache.set(userId, {
        at: Date.now() - USER_CACHE_TTL_MS + FAILED_USER_RETRY_MS,
        author,
      });
      return author;
    }
    // The account's gateway sees every channel it is in, so over weeks of
    // uptime this met most of the workspace. Oldest-inserted goes first.
    if (this.userCache.size >= USER_CACHE_MAX) {
      const oldest = this.userCache.keys().next().value;
      if (oldest !== undefined) {
        this.userCache.delete(oldest);
      }
    }
    this.userCache.set(userId, { at: Date.now(), author });
    return author;
  }

  /**
   * A thread's (or a one-conversation channel's) NEWEST `limit` messages, oldest
   * first, with a thread's first message always in front of them.
   *
   * `oldest`/`latest` bound the read by Slack ts. A returned `nextCursor` means
   * older messages in those bounds were NOT read: the page budget ran out, or
   * `limit` was reached first.
   */
  async fetchMessages(
    threadId: string,
    {
      asUserAccount = false,
      cached = false,
      cursor,
      latest,
      limit = 100,
      maxPages = 10,
      oldest,
    }: {
      /**
       * Read with kyto's user-account session: a turn answering AS that
       * account, in a thread (its DMs above all) the app may not be in. Only
       * ever for the conversation that account was pinged in: the prompt's
       * read, and readConversationHistory on that conversation only (#355).
       */
      asUserAccount?: boolean;
      /**
       * Serve the thread from the event-fed copy when there is one (the
       * prompt's read, which sits in front of the model request). A hit is
       * still checked against Slack in the background. The app's view only:
       * the user account's threads don't reach the app's events.
       */
      cached?: boolean;
      cursor?: string;
      latest?: string;
      limit?: number;
      maxPages?: number;
      oldest?: string;
    } = {}
  ): Promise<{ messages: Message[]; nextCursor?: string }> {
    const { channel, threadTs } = this.decodeThreadId(threadId);
    const pageSize = Math.min(limit, SLACK_MAX_PAGE);
    let raw: RawSlackMessage[] = [];
    let nextCursor = cursor;
    const client = asUserAccount
      ? this.requireUserAccountClient()
      : this.webClient;
    if (!threadTs) {
      // A channel that is one conversation: its top-level history. Slack pages
      // it NEWEST first, so the walk always reaches the end — a cursor left
      // over means messages between `oldest` and the newest page were never
      // read, which callers take the same way as an unfinished thread walk.
      const walk = async (reader: WebClient) => {
        for (let page = 0; page < maxPages; page += 1) {
          const result = await reader.conversations.history({
            channel,
            ...(nextCursor ? { cursor: nextCursor } : {}),
            ...(latest ? { latest } : {}),
            ...(oldest ? { oldest } : {}),
            limit: pageSize,
          });
          raw = raw.concat((result.messages ?? []) as RawSlackMessage[]);
          nextCursor = result.response_metadata?.next_cursor || undefined;
          if (!nextCursor || raw.length >= limit) {
            break;
          }
        }
      };
      await (asUserAccount
        ? walk(client)
        : this.readPublicChannel({ channel, read: walk }));
      raw.reverse();
      return {
        messages: await this.hydrateMessages(raw.slice(-limit), channel),
        // Without `oldest` the newest `limit` is everything asked for.
        nextCursor: oldest ? nextCursor : undefined,
      };
    }
    // The thread's first message, then the newest `limit` of the rest.
    const newest = (all: RawSlackMessage[]): RawSlackMessage[] => {
      const root = all.find(({ ts }) => ts === threadTs);
      const rest = all.filter(({ ts }) => ts !== threadTs).slice(-limit);
      return root ? [root, ...rest] : rest;
    };
    const useCache = cached && !asUserAccount && !cursor && !latest;
    const held = useCache
      ? this.threadCache.get({ key: `${channel}:${threadTs}`, oldest })
      : undefined;
    if (held) {
      this.readThreadIntoCache({
        channel,
        oldest,
        pages: maxPages,
        threadTs,
      }).catch(() => undefined);
      return { messages: await this.hydrateMessages(newest(held), channel) };
    }
    const replies = (reader: WebClient) =>
      this.readReplies({
        channel,
        client: reader,
        cursor,
        latest,
        oldest,
        pages: maxPages,
        pageSize,
        threadTs,
        want: limit,
      });
    ({ nextCursor, raw } = asUserAccount
      ? await replies(client)
      : await this.readPublicChannel({
          channel,
          // Only the app's own read feeds the cache: the user account's
          // answer is for a channel whose events the app no longer gets.
          read: (reader, asAccount) =>
            useCache && !asAccount
              ? this.readThreadIntoCache({
                  channel,
                  oldest,
                  pages: maxPages,
                  threadTs,
                })
              : replies(reader),
        }));
    return {
      messages: await this.hydrateMessages(newest(raw), channel),
      nextCursor,
    };
  }

  /**
   * Re-reads a thread the cache holds, off the request path: after a turn, so
   * the next one sees kyto's own reply exactly as Slack has it.
   */
  async refreshCachedThread(threadId: string): Promise<void> {
    const { channel, threadTs } = this.decodeThreadId(threadId);
    const held = threadTs
      ? this.threadCache.oldestOf(`${channel}:${threadTs}`)
      : undefined;
    if (!(threadTs && held)) {
      return;
    }
    await this.readThreadIntoCache({
      channel,
      oldest: held.oldest,
      pages: CACHED_THREAD_MAX_PAGES,
      threadTs,
    });
  }

  private async readThreadIntoCache({
    channel,
    oldest,
    pages,
    threadTs,
  }: {
    channel: string;
    oldest: string | undefined;
    pages: number;
    threadTs: string;
  }): Promise<{ nextCursor?: string; raw: RawSlackMessage[] }> {
    const key = `${channel}:${threadTs}`;
    this.threadCache.beginRead(key);
    try {
      const read = await this.readReplies({
        channel,
        client: this.webClient,
        oldest,
        pages,
        pageSize: SLACK_MAX_PAGE,
        threadTs,
      });
      if (read.nextCursor) {
        this.threadCache.dropRead(key);
        return read;
      }
      const { drifted } = this.threadCache.finishRead({
        key,
        oldest,
        raw: read.raw,
      });
      if (drifted) {
        // Counts only: how often events alone did not match Slack.
        this.logger.info(
          { messages: read.raw.length, thread: key },
          '[thread-cache] cached copy had drifted from Slack; replaced'
        );
      }
      return read;
    } catch (error) {
      this.threadCache.dropRead(key);
      throw error;
    }
  }

  /**
   * Runs a read as the app; when Slack refuses it because the app is not in
   * the channel and the channel is PUBLIC, runs it again as kyto's user
   * account, which can read any public channel without joining. Reads used to
   * join instead, and that put kyto back into channels that had just removed
   * it. Never for a private channel: the user account may be in ones the asker
   * is not.
   */
  async readPublicChannel<T>({
    channel,
    read,
  }: {
    channel: string;
    read: (reader: WebClient, asAccount: boolean) => Promise<T>;
  }): Promise<T> {
    try {
      return await read(this.webClient, false);
    } catch (error) {
      const code = slackErrorSchema.safeParse(error).data?.data?.error;
      if (!(this.userAccountClient && code === 'not_in_channel')) {
        throw error;
      }
      const info = await this.webClient.conversations
        .info({ channel })
        .catch(() => undefined);
      const found = info?.channel;
      if (
        !found ||
        found.is_private !== false ||
        found.is_im ||
        found.is_mpim
      ) {
        throw error;
      }
      this.logger.info(
        { channel },
        '[harness] app is not in that public channel; read it as the user account'
      );
      return await read(this.userAccountClient, true);
    }
  }

  /**
   * A thread's raw messages, oldest first. Slack pages a thread NEWEST first
   * (each page oldest-first inside, and led by the thread's first message)
   * unless only `oldest` is given, when it pages forward; measured 2026-12-23.
   * Taken for forward paging, a thread past one page came back in the wrong
   * order and "the newest 40" were from hours earlier (#84). So `latest` always
   * goes along, and the pages are put in order here.
   */
  async readReplies({
    channel,
    client,
    cursor,
    latest,
    oldest,
    pages,
    pageSize,
    threadTs,
    want = Number.POSITIVE_INFINITY,
  }: {
    channel: string;
    client: WebClient;
    cursor?: string;
    latest?: string;
    oldest: string | undefined;
    pages: number;
    pageSize: number;
    threadTs: string;
    /** Stop once this many replies are in; the rest are older. */
    want?: number;
  }): Promise<{ nextCursor?: string; raw: RawSlackMessage[] }> {
    const byTs = new Map<string, RawSlackMessage>();
    let nextCursor = cursor;
    // A day ahead, so a clock behind Slack's never hides the newest message.
    const until =
      latest ?? (Date.now() / MS_PER_SECOND + SECONDS_PER_DAY).toFixed(6);
    for (let page = 0; page < pages; page += 1) {
      const result = await client.conversations.replies({
        channel,
        ...(nextCursor ? { cursor: nextCursor } : {}),
        inclusive: latest !== undefined,
        latest: until,
        ...(oldest ? { oldest } : {}),
        limit: pageSize,
        ts: threadTs,
      });
      for (const message of (result.messages ?? []) as RawSlackMessage[]) {
        if (message.ts) {
          byTs.set(message.ts, message);
        }
      }
      nextCursor = result.response_metadata?.next_cursor || undefined;
      if (!nextCursor || byTs.size > want) {
        break;
      }
    }
    return {
      nextCursor,
      raw: [...byTs.values()].sort((a, b) => Number(a.ts) - Number(b.ts)),
    };
  }

  /** Top-level channel history, newest first (Slack's native order). */
  async fetchChannelMessages(
    channelId: string,
    {
      cursor,
      latest,
      limit = 100,
      oldest,
    }: {
      cursor?: string;
      latest?: string;
      limit?: number;
      oldest?: string;
    } = {}
  ): Promise<{ messages: Message[]; nextCursor?: string }> {
    const channel = channelId.startsWith('slack:')
      ? (channelId.split(':')[1] ?? channelId)
      : channelId;
    const result = await this.readPublicChannel({
      channel,
      read: (reader) =>
        reader.conversations.history({
          channel,
          ...(cursor ? { cursor } : {}),
          ...(latest ? { latest } : {}),
          ...(oldest ? { oldest } : {}),
          limit,
        }),
    });
    return {
      messages: await this.hydrateMessages(
        (result.messages ?? []) as RawSlackMessage[],
        channel
      ),
      nextCursor: result.response_metadata?.next_cursor || undefined,
    };
  }

  /** Recent threads in a channel (history entries that have replies). */
  async listThreads(
    channelId: string,
    { cursor, limit = 20 }: { cursor?: string; limit?: number } = {}
  ): Promise<{
    nextCursor?: string;
    threads: {
      id: string;
      lastReplyAt?: Date;
      replyCount: number;
      rootMessage: Message;
    }[];
  }> {
    const channel = channelId.startsWith('slack:')
      ? (channelId.split(':')[1] ?? channelId)
      : channelId;
    const result = await this.readPublicChannel({
      channel,
      read: (reader) =>
        reader.conversations.history({
          channel,
          ...(cursor ? { cursor } : {}),
          limit,
        }),
    });
    const raw = ((result.messages ?? []) as RawSlackMessage[]).filter(
      (entry) => Number((entry as { reply_count?: number }).reply_count) > 0
    );
    const roots = await this.hydrateMessages(raw, channel);
    return {
      nextCursor: result.response_metadata?.next_cursor || undefined,
      threads: roots.map((rootMessage, index) => {
        const entry = raw[index] as {
          latest_reply?: string;
          reply_count?: number;
        };
        return {
          id: rootMessage.threadId,
          lastReplyAt: entry?.latest_reply
            ? new Date(Number.parseFloat(entry.latest_reply) * 1000)
            : undefined,
          replyCount: Number(entry?.reply_count ?? 0),
          rootMessage,
        };
      }),
    };
  }

  /** Messages read with someone else's client, as kyto's own. */
  async readWith({
    channel,
    read,
  }: {
    channel: string;
    read: () => Promise<{ nextCursor?: string; raw: unknown[] }>;
  }): Promise<{ messages: Message[]; nextCursor?: string }> {
    const { nextCursor, raw } = await read();
    return {
      messages: await this.hydrateMessages(raw as RawSlackMessage[], channel),
      nextCursor,
    };
  }

  private async hydrateMessages(
    rawMessages: RawSlackMessage[],
    channel: string
  ): Promise<Message[]> {
    return await Promise.all(
      rawMessages
        .filter((raw) => raw.ts)
        .map(async (raw) => {
          // kyto's own custom-identity posts carry only its bot id; read back,
          // they are still kyto speaking, not some other bot.
          const own =
            !raw.user && raw.bot_id !== undefined && raw.bot_id === this.botId;
          const author = raw.user
            ? await this.getUser(raw.user)
            : {
                isBot: true,
                isMe: own,
                userId:
                  own && this.botUserId
                    ? this.botUserId
                    : (raw.bot_id ?? 'bot'),
                userName:
                  typeof raw.username === 'string'
                    ? raw.username
                    : (raw.bot_id ?? 'bot'),
              };
          return this.buildMessage({ ...raw, channel }, author);
        })
    );
  }

  addReaction(
    threadId: string,
    messageId: string,
    name: string
  ): Promise<unknown> {
    const { channel } = this.decodeThreadId(threadId);
    return this.webClient.reactions.add({
      channel,
      name: reactionName(name),
      timestamp: messageId,
    });
  }

  removeReaction(
    threadId: string,
    messageId: string,
    name: string
  ): Promise<unknown> {
    const { channel } = this.decodeThreadId(threadId);
    return this.webClient.reactions.remove({
      channel,
      name: reactionName(name),
      timestamp: messageId,
    });
  }

  // ── Assistant surface ───────────────────────────────────────────────────

  async setAssistantStatus(
    channelId: string,
    threadTs: string,
    status: string,
    loadingMessages?: string[]
  ): Promise<void> {
    await this.webClient.assistant.threads.setStatus({
      channel_id: channelId,
      ...(loadingMessages ? { loading_messages: loadingMessages } : {}),
      status,
      thread_ts: threadTs,
    });
  }

  async setSuggestedPrompts(
    channelId: string,
    threadTs: string,
    prompts: { message: string; title: string }[]
  ): Promise<void> {
    await this.webClient.assistant.threads.setSuggestedPrompts({
      channel_id: channelId,
      prompts: prompts as [{ message: string; title: string }],
      thread_ts: threadTs,
    });
  }

  // ── Native streaming (task cards) ───────────────────────────────────────

  /**
   * Stream chunks to Slack's native streaming API. Strings and markdown_text
   * chunks append as streamed text; task_update chunks render as native task
   * cards. Falls back to text-only if structured chunks are rejected.
   */
  async stream(
    threadId: string,
    chunks: AsyncIterable<string | StreamChunk>,
    options: {
      recipientTeamId: string;
      recipientUserId: string;
      taskDisplayMode?: 'plan';
      // Called when the card is about to rotate, i.e. a new plan MESSAGE is
      // starting. Whatever it returns is appended to the message being closed —
      // a task card only exists inside the stream it was appended to, so
      // anything still mid-flight has to be finished here or it spins forever.
      onRotate?: () => StreamChunk[];
      // Blocks to put under the LAST message when the stream ends (the reply
      // footer). Asked for only if that message has content; a caller whose
      // callback was never called has to post them some other way.
      finalBlocks?: () => Promise<unknown[] | undefined>;
      // A new message of this stream got its first content: it is now the
      // thread's newest message (the todo list moves under it).
      onNewMessage?: () => void;
      // Each message this posts, as it is posted: a stream that THROWS returns
      // nothing, and a caller that takes its messages back (a silent turn's
      // plan, #34) needs them anyway.
      onPosted?: (ts: string) => void;
      // Whether a throw out of the stream is the turn really failing, so its
      // open cards are left as they were and Slack titles the plan "Something
      // went wrong". Anything else closes them as done.
      showFailure?: (error: unknown) => boolean;
      // Per-message identity override (needs chat:write.customize). Used so a
      // subagent's own streamed message posts as "kyto subagent" + its icon.
      username?: string;
      iconEmoji?: string;
      iconUrl?: string;
    }
  ): Promise<string[]> {
    // The ts of every message this posted, so a caller can take them back.
    const postedTs: string[] = [];
    const posted = {
      push: (ts: string) => {
        postedTs.push(ts);
        options.onPosted?.(ts);
      },
    };
    const { channel, threadTs } = this.decodeThreadId(threadId);
    const streamArgs = {
      channel,
      recipient_team_id: options.recipientTeamId,
      recipient_user_id: options.recipientUserId,
      ...(options.taskDisplayMode
        ? { task_display_mode: options.taskDisplayMode }
        : {}),
      ...(options.username ? { username: options.username } : {}),
      ...(options.iconEmoji ? { icon_emoji: options.iconEmoji } : {}),
      ...(options.iconUrl ? { icon_url: options.iconUrl } : {}),
    };
    // No thread: a channel that is one conversation, streamed at its top level.
    const startStreamer = () =>
      threadTs
        ? this.webClient.chatStream({ ...streamArgs, thread_ts: threadTs })
        : new TopLevelStreamer({
            args: streamArgs,
            client: this.webClient,
            logger: this.logger,
          });
    let streamer = startStreamer();
    let streamStartedAt = Date.now();
    // Whether the CURRENT streamer has appended anything: decides whether to stop
    // it (both on rotation and at the end). Reset on each rotation.
    let currentHasContent = false;
    const markContent = () => {
      if (!currentHasContent) {
        currentHasContent = true;
        options.onNewMessage?.();
      }
    };
    // Reply text in the current message, against MESSAGE_TEXT_CHARS.
    let currentTextChars = 0;
    // Card chunks sent into the current message: they fill it too, and a
    // message that filled up refuses the stop that would close its cards, so
    // it was left drawn as "Something went wrong" (#30, #20). By card id: an
    // update replaces its card's size instead of adding to it.
    const cardCosts = new Map<string, number>();
    let otherChunksCost = 0;
    const cardsCost = () =>
      [...cardCosts.values()].reduce(
        (sum, cost) => sum + cost,
        otherChunksCost
      );
    // Distinct cards in the current message, against MESSAGE_MAX_CARDS.
    const currentCardIds = new Set<string>();
    // A message cut by a rotation with no words in it reads as an empty
    // "Thinking completed" (#359): it is deleted once the next one shows
    // something, so the thread never goes blank in between.
    const wordless: string[] = [];
    let currentHasBlocks = false;
    let currentHasFooter = false;
    const hasWords = () =>
      currentHasBlocks || currentTextChars > unflushedText.length;
    const deleteWordless = async (): Promise<void> => {
      for (const ts of wordless.splice(0)) {
        await this.webClient.chat
          .delete({ channel, ts })
          .then(() => {
            const index = postedTs.indexOf(ts);
            if (index !== -1) {
              postedTs.splice(index, 1);
            }
          })
          .catch((error: unknown) => {
            this.logger.warn(
              { err: error, ts },
              '[harness] could not remove a message with only cards in it'
            );
          });
      }
    };
    // Cards that never got a slot: their later updates are dropped too, or the
    // closing chunk would arrive as a new card. Steps counted on the open
    // "more steps" card of the current message.
    const unshownCards = new Set<string>();
    let moreSteps = 0;
    let rotating = false;
    // Reply text the current streamer holds but Slack has not taken: a failed
    // flush stays in the buffer of a streamer that is about to be dropped, so
    // the next one is handed it, or up to a buffer's worth of reply vanishes.
    let unflushedText = '';
    // Slack refused the stream itself (channel_type_not_supported in a private
    // channel, #126): the reply was written and then thrown away, with "the
    // reply above may be partial" under nothing. From then on the text goes out
    // as ordinary messages instead, posted and then edited as it grows.
    let refused = false;
    let refusedText = '';
    // The plain message the refused reply's current text is going into, kept
    // current with chat.update the way the stream would have been. Before
    // this, a stream Slack refused only for the STREAMING calls
    // (`restricted_action` on chat.startStream in a channel where
    // chat.postMessage works, 2026-12-18) held every line until the turn
    // ended: six silent minutes while kyto worked.
    let liveTs: string | undefined;
    // The app's own chat.postMessage was refused too (#172): the text waits
    // for the end and goes out from kyto's account or by DM, cards dropped.
    let appBlocked: { code: string; gone: boolean } | undefined;
    // Task cards of a refused stream, as `plan` blocks in posted messages.
    // A card's later updates go to the message that holds it.
    type Card = Extract<StreamChunk, { type: 'task_update' }>;
    interface PlainPlan {
      dirty: boolean;
      tasks: Map<string, Card>;
      ts?: string;
    }
    const plainPlans: PlainPlan[] = [];
    const planOfCard = new Map<string, PlainPlan>();
    let currentPlan: PlainPlan | undefined;
    // Reply text came after the current plan: the next card starts a new
    // plan under it rather than growing the one above the text.
    let textSincePlan = false;
    let plainTimer: ReturnType<typeof setTimeout> | undefined;
    let plainChain: Promise<void> = Promise.resolve();
    let lastPlainEditAt = 0;
    const identity = {
      ...(options.username ? { username: options.username } : {}),
      ...(options.iconEmoji ? { icon_emoji: options.iconEmoji } : {}),
      ...(options.iconUrl ? { icon_url: options.iconUrl } : {}),
    };
    // apiCall: the typed postMessage has no overload for a markdown block
    // with an optional thread.
    const postAs = (client: WebClient, markdown: string) =>
      client.apiCall('chat.postMessage', {
        blocks: [{ text: markdown, type: 'markdown' }],
        channel,
        text: markdown.slice(0, NOTIFICATION_TEXT_CHARS),
        ...(threadTs ? { thread_ts: threadTs } : {}),
        ...(client === this.webClient ? identity : {}),
      });
    const richText = (text: string) => ({
      elements: [
        {
          elements: [{ text: cut(text, PLAIN_CARD_BODY_CHARS), type: 'text' }],
          type: 'rich_text_section',
        },
      ],
      type: 'rich_text',
    });
    const planBlocks = (plan: PlainPlan) => {
      const tasks = [...plan.tasks.values()];
      const title = tasks.some((task) => task.status === 'in_progress')
        ? 'Working'
        : 'Done';
      return {
        blocks: filterOutboundDeep([
          {
            tasks: tasks.map((task) => ({
              // No card is ever shown as `error` (see openCards below).
              status: task.status === 'error' ? 'complete' : task.status,
              task_id: task.id,
              title: cut(task.title, SHRUNK_TITLE_CHARS),
              ...(task.details ? { details: richText(task.details) } : {}),
              ...(task.output ? { output: richText(task.output) } : {}),
            })),
            title,
            type: 'plan',
          },
        ]),
        text: title,
      };
    };
    // Posts what is new and edits what changed: plans first, so a plan made
    // before the current text is never posted under it.
    const flushPlain = async (): Promise<void> => {
      lastPlainEditAt = Date.now();
      if (appBlocked) {
        return;
      }
      for (const plan of plainPlans) {
        if (!plan.dirty || appBlocked) {
          continue;
        }
        plan.dirty = false;
        const content = planBlocks(plan);
        try {
          if (plan.ts) {
            await this.webClient.apiCall('chat.update', {
              ...content,
              channel,
              ts: plan.ts,
            });
            continue;
          }
          const sent = await this.webClient.apiCall('chat.postMessage', {
            ...content,
            channel,
            ...(threadTs ? { thread_ts: threadTs } : {}),
            ...identity,
          });
          plan.ts = startedStreamSchema.safeParse(sent).data?.ts;
          if (plan.ts) {
            posted.push(plan.ts);
          }
          options.onNewMessage?.();
        } catch (error) {
          const gone = threadGoneCode(error);
          const code = gone ?? cannotPostCode(error);
          if (code && !plan.ts) {
            appBlocked = { code, gone: Boolean(gone) };
            return;
          }
          this.logger.warn(
            { err: error },
            '[harness] plain plan update failed'
          );
        }
      }
      const text = refusedText;
      if (!text.trim()) {
        return;
      }
      try {
        if (liveTs) {
          await this.webClient.apiCall('chat.update', {
            blocks: [{ text, type: 'markdown' }],
            channel,
            text: text.slice(0, NOTIFICATION_TEXT_CHARS),
            ts: liveTs,
          });
          return;
        }
        const sent = await postAs(this.webClient, text);
        liveTs = startedStreamSchema.safeParse(sent).data?.ts;
        if (liveTs) {
          posted.push(liveTs);
        }
        options.onNewMessage?.();
      } catch (error) {
        const gone = threadGoneCode(error);
        const code = gone ?? cannotPostCode(error);
        if (code && !liveTs) {
          appBlocked = { code, gone: Boolean(gone) };
          return;
        }
        this.logger.warn({ err: error }, '[harness] plain reply update failed');
      }
    };
    const queuePlainFlush = (): Promise<void> => {
      // A failed round must not wedge every later one.
      plainChain = plainChain.then(flushPlain).catch((error: unknown) => {
        this.logger.warn({ err: error }, '[harness] plain reply flush failed');
      });
      return plainChain;
    };
    // At most one edit round per PLAIN_EDIT_MS: chat.update is rate-limited
    // per channel, and a token-by-token reply would hit it at once.
    const schedulePlainFlush = (): void => {
      if (appBlocked || plainTimer) {
        return;
      }
      plainTimer = setTimeout(
        () => {
          plainTimer = undefined;
          queuePlainFlush().catch(() => undefined);
        },
        Math.max(0, lastPlainEditAt + PLAIN_EDIT_MS - Date.now())
      );
    };
    const settlePlain = async (): Promise<void> => {
      clearTimeout(plainTimer);
      plainTimer = undefined;
      await plainChain;
    };
    const plainCard = async (card: Card): Promise<void> => {
      const known = planOfCard.get(card.id);
      if (known) {
        known.tasks.set(card.id, card);
        known.dirty = true;
        schedulePlainFlush();
        return;
      }
      if (textSincePlan) {
        // The text so far ends its message; the card goes under it.
        await postRefusedText();
        currentPlan = undefined;
        textSincePlan = false;
      }
      if (!currentPlan || currentPlan.tasks.size >= PLAIN_MAX_CARDS) {
        currentPlan = { dirty: true, tasks: new Map() };
        plainPlans.push(currentPlan);
      }
      currentPlan.tasks.set(card.id, card);
      currentPlan.dirty = true;
      planOfCard.set(card.id, currentPlan);
      schedulePlainFlush();
    };
    // Ends the current plain text message with everything it holds.
    const postRefusedText = async (): Promise<void> => {
      await settlePlain();
      if (!appBlocked) {
        await queuePlainFlush();
      }
      const text = refusedText;
      refusedText = '';
      currentTextChars = 0;
      const wasLive = liveTs;
      liveTs = undefined;
      if (wasLive || !text.trim()) {
        return;
      }
      // Only text the app could not post is left here: it goes from kyto's
      // account (a member wherever it heard the ping), failing that by DM to
      // the asker, either way with a note saying why (#172).
      if (!appBlocked) {
        // The post failed some other way (logged by the flush): once more,
        // letting that failure end the turn rather than lose the reply.
        const sent = await postAs(this.webClient, text);
        const ts = startedStreamSchema.safeParse(sent).data?.ts;
        if (ts) {
          posted.push(ts);
        }
        options.onNewMessage?.();
        return;
      }
      const { code, gone } = appBlocked;
      this.logger.warn(
        { channel, code },
        '[harness] the app may not post here; sending the reply another way'
      );
      const account = this.userAccountClient;
      // A deleted thread is gone for the account too: straight to the DM.
      const viaAccount =
        account && !gone
          ? await postAs(
              account,
              `${text}\n\n${cannotPostNote({ code, via: 'account' })}`
            ).catch((accountError: unknown) => {
              this.logger.warn(
                { channel, err: accountError },
                '[harness] the account could not post there either'
              );
              return;
            })
          : undefined;
      if (!viaAccount) {
        const dm = await this.webClient.conversations.open({
          users: options.recipientUserId,
        });
        await this.webClient.apiCall('chat.postMessage', {
          blocks: [
            {
              text: `${cannotPostNote({ channel, code, via: 'dm' })}\n\n${text}`,
              type: 'markdown',
            },
          ],
          channel: dm.channel?.id ?? options.recipientUserId,
          text: text.slice(0, NOTIFICATION_TEXT_CHARS),
        });
        options.onNewMessage?.();
        return;
      }
      const ts = startedStreamSchema.safeParse(viaAccount).data?.ts;
      if (ts) {
        posted.push(ts);
      }
      options.onNewMessage?.();
    };
    const sendText = async (text: string): Promise<void> => {
      unflushedText += text;
      await streamer.append({ markdown_text: text });
      if (unflushedText.length >= STREAM_BUFFER_CHARS) {
        unflushedText = '';
      }
      currentTextChars += text.length;
      markContent();
      await deleteWordless();
    };
    const restartStreamer = async (): Promise<void> => {
      if (streamer.ts && currentHasContent && !hasWords()) {
        wordless.push(streamer.ts);
      }
      // A new message never opens on an empty line (the break it was cut at).
      const carried = unflushedText.replace(LEADING_BLANK_LINES, '');
      unflushedText = '';
      streamer = startStreamer();
      streamStartedAt = Date.now();
      currentHasContent = false;
      currentTextChars = 0;
      currentHasBlocks = false;
      cardCosts.clear();
      otherChunksCost = 0;
      currentCardIds.clear();
      moreSteps = 0;
      if (carried) {
        await sendReplyText(carried);
      }
    };
    let structuredSupported = true;
    // Cards left `in_progress` (or `error`) in a stopped message make Slack
    // title the WHOLE plan "Something went wrong", even on a turn that then
    // answered fine: five separate triggers so far (#28, #30, #123, #191).
    // The harness now owns the rule rather than each trigger: no card is ever
    // sent as `error` (its output already says what failed), and whatever is
    // still open when a message stops is closed as done. The headline is left
    // to a turn that really failed.
    const openCards = new Map<string, string>();
    const closingChunks = (settle: StreamChunk[]): StreamChunk[] => {
      const settled = new Set(
        settle.flatMap((chunk) =>
          chunk.type === 'task_update' && chunk.status !== 'in_progress'
            ? [chunk.id]
            : []
        )
      );
      return [...openCards]
        .filter(([id]) => !settled.has(id))
        .map(([id, title]) => ({
          id,
          status: 'complete',
          title,
          type: 'task_update',
        }));
    };
    const appendChunk = async (incoming: StreamChunk): Promise<void> => {
      if (refused) {
        if (incoming.type === 'task_update') {
          await plainCard(incoming);
        }
        return;
      }
      if (!structuredSupported) {
        return;
      }
      let chunk: StreamChunk =
        incoming.type === 'task_update' && incoming.status === 'error'
          ? { ...incoming, status: 'complete' }
          : incoming;
      if (chunk.type === 'task_update') {
        if (unshownCards.has(chunk.id)) {
          return;
        }
        if (
          !currentCardIds.has(chunk.id) &&
          currentCardIds.size >= MESSAGE_MAX_CARDS - 1
        ) {
          unshownCards.add(chunk.id);
          moreSteps += 1;
          chunk = {
            id: MORE_STEPS_CARD_ID,
            status: 'in_progress',
            title: `${moreSteps} more step${moreSteps === 1 ? '' : 's'}`,
            type: 'task_update',
          };
        }
      }
      // Rotate while the message still has room to be closed, rather than
      // when Slack says it is full. Card size only counts once the message
      // holds reply text: measured 2026-12-18, Slack took 48 cards of ~3k
      // chars each (144k) in a card-only message, but refused text plus three
      // of them (~12k). Counting cards alone split one long tool run into
      // three card-only messages.
      const size = chunkCost(chunk);
      const newCard = 'id' in chunk && !currentCardIds.has(chunk.id);
      const replaced = 'id' in chunk ? (cardCosts.get(chunk.id) ?? 0) : 0;
      if (
        !rotating &&
        currentHasContent &&
        ((currentTextChars > 0 &&
          currentTextChars + cardsCost() - replaced + size >
            MESSAGE_TEXT_CHARS) ||
          (newCard && currentCardIds.size >= MESSAGE_MAX_CARDS))
      ) {
        await rotate();
      }
      const count = () => {
        if ('id' in chunk) {
          currentCardIds.add(chunk.id);
          cardCosts.set(chunk.id, size);
        } else {
          otherChunksCost += size;
        }
      };
      count();
      const send = async (sent: StreamChunk = chunk) => {
        await streamer.append({
          chunks: [filterOutboundDeep(sent)] as never,
        });
        // A chunk flushes the text buffered ahead of it.
        unflushedText = '';
        markContent();
        if (sent.type === 'blocks') {
          currentHasBlocks = true;
        }
        await deleteWordless();
        // Only once Slack took it. Marked closed BEFORE the send, a card whose
        // closing chunk a full message refused was forgotten by every settle
        // list, so the old message stopped with it in progress: "Something
        // went wrong" on a turn that answered fine (#242).
        if (chunk.type === 'task_update') {
          if (chunk.status === 'in_progress') {
            openCards.set(chunk.id, chunk.title);
          } else {
            openCards.delete(chunk.id);
          }
        }
      };
      // One card too big for even an empty message (a long heredoc as its
      // title, a build log as its output) used to latch the whole turn
      // text-only: three times in one user's day, every card after
      // it gone. The card goes again with its text cut; failing that, only
      // it is dropped.
      const sendShrunk = async (): Promise<void> => {
        // Reply text is never cut: the text-only path still delivers it.
        if (chunk.type !== 'task_update') {
          structuredSupported = false;
          this.logger.warn(
            '[harness] structured stream chunk rejected; text-only fallback'
          );
          return;
        }
        try {
          await send(shrinkChunk(chunk));
        } catch (shrunkError) {
          this.logger.warn(
            { err: shrunkError },
            '[harness] a card too large for a message was dropped'
          );
        }
      };
      try {
        await send();
      } catch (error) {
        // A FULL message is not a rejected chunk either: latching text-only
        // here dropped every later card of the turn. The chunk never landed,
        // so it is sent again at the top of a new message. What onRotate
        // settles the outgoing message with rides on its STOP, which takes
        // chunks: dropped, its open cards rendered as "Something went wrong"
        // on a reply that went on fine (#123). A second rejection is a real one.
        if (String(error).includes(MESSAGE_FULL) && currentHasContent) {
          this.logger.warn(
            {
              cards: currentCardIds.size,
              cardsCost: cardsCost(),
              err: error,
              size,
              textChars: currentTextChars,
            },
            '[harness] streamed message full; continuing in a new message'
          );
          // A refused CLOSING chunk belongs to a card of the old message
          // (still in openCards, so the stop closes it as done); its id doesn't
          // exist in the next one, so it is not sent again there.
          const closesOldCard =
            chunk.type === 'task_update' &&
            chunk.status !== 'in_progress' &&
            openCards.has(chunk.id);
          await stopStreamer({ final: false, settle: options.onRotate?.() });
          await restartStreamer();
          if (closesOldCard) {
            return;
          }
          count();
          try {
            await send();
          } catch (retryError) {
            if (!String(retryError).includes(MESSAGE_FULL)) {
              structuredSupported = false;
              this.logger.warn(
                { err: retryError },
                '[harness] structured stream chunk rejected; text-only fallback'
              );
              return;
            }
            await sendShrunk();
          }
          return;
        }
        if (String(error).includes(MESSAGE_FULL)) {
          await sendShrunk();
          return;
        }
        // An EXPIRED stream is not a rejected chunk: latching text-only here
        // dropped every later card of the turn, and the card left mid-flight
        // in the dead message rendered as "Something went wrong" (issue #30).
        if (String(error).includes(STREAM_EXPIRED)) {
          this.logger.warn(
            { err: error },
            '[harness] stream expired; continuing in a new message'
          );
          // The caller still forgets its open cards — their ids don't exist in
          // the new message — but what it would settle them with has nowhere
          // to go.
          options.onRotate?.();
          if (streamer.ts) {
            posted.push(streamer.ts);
          }
          await restartStreamer();
          return;
        }
        // The stream never started because Slack refuses the STREAMING calls
        // here, often in a channel where it takes chat.postMessage: the
        // reply goes on as posted messages kept current with chat.update,
        // cards included. Latched text-only instead, the stream that never
        // opened held every line until the turn ended.
        if (!streamer.ts && (cannotPostCode(error) || threadGoneCode(error))) {
          this.logger.warn(
            { err: error },
            '[harness] Slack refused the stream; reply continues as plain messages'
          );
          refused = true;
          structuredSupported = false;
          // Text the never-started stream held came before this card.
          refusedText += unflushedText;
          unflushedText = '';
          currentTextChars = refusedText.length;
          currentHasContent = false;
          textSincePlan = Boolean(refusedText.trim());
          if (chunk.type === 'task_update') {
            await plainCard(chunk);
          }
          return;
        }
        structuredSupported = false;
        this.logger.warn(
          { err: error },
          '[harness] structured stream chunk rejected; text-only fallback'
        );
      }
    };
    // A message stops with every card it holds closed as done, whatever ended
    // it, EXCEPT a turn that failed outright (`showFailure`, #242: no model
    // was left to answer). A provider failing mid-turn while another model
    // finishes it is not that: a successful turn once showed "Something went
    // wrong" on a length rotation.
    const stopStreamer = async ({
      failed = false,
      final,
      settle: given = [],
    }: {
      /** The turn itself failed: its cards keep the statuses it gave them. */
      failed?: boolean;
      final: boolean;
      /** Chunks that finish the message's open cards. */
      settle?: StreamChunk[];
    }): Promise<void> => {
      const shown = given.filter(
        (chunk) => !('id' in chunk && unshownCards.has(chunk.id))
      );
      const settle = failed
        ? shown
        : [
            ...shown.map((chunk) =>
              chunk.type === 'task_update' && chunk.status !== 'complete'
                ? { ...chunk, status: 'complete' as const }
                : chunk
            ),
            ...closingChunks(shown),
          ];
      // Cards went out in this stream if any are being closed: a text-only
      // latch later in the turn must not leave them open.
      const closesCards = settle.some((chunk) => chunk.type === 'task_update');
      openCards.clear();
      if (!currentHasContent) {
        return;
      }
      const blocks = final ? await options.finalBlocks?.() : undefined;
      currentHasFooter = blocks !== undefined;
      try {
        await streamer.stop({
          ...(blocks ? { blocks: blocks as never } : {}),
          ...(settle.length > 0 && (structuredSupported || closesCards)
            ? {
                chunks: settle.map((chunk) =>
                  filterOutboundDeep(chunk)
                ) as never,
              }
            : {}),
        });
        unflushedText = '';
      } catch (error) {
        this.logger.warn({ err: error }, '[harness] stream stop failed');
        // The stream never started because the app may not post here at all
        // (#172), or the thread's root was deleted (#267): its text only ever
        // reached the buffer, so the stop is the first Slack call to say no.
        // Send that text the refused way.
        if (!streamer.ts && (cannotPostCode(error) || threadGoneCode(error))) {
          refused = true;
          structuredSupported = false;
          refusedText += unflushedText;
          unflushedText = '';
          await postRefusedText();
          return;
        }
        // A full message refuses the stop too, its unsent text riding along.
        // Stopped again WITHOUT that text (it stays in unflushedText for the
        // next message) but still carrying the settle chunks: closed bare, its
        // open cards stayed in progress, which Slack draws as "Something went
        // wrong" on a reply that went on fine (#30, #123). Bare only if that is
        // refused too, or it spins until Slack expires it.
        if (streamer.ts) {
          const ts = streamer.ts;
          const settled =
            settle.length > 0 && (structuredSupported || closesCards)
              ? await this.webClient
                  .apiCall('chat.stopStream', {
                    channel,
                    chunks: settle.map((chunk) => filterOutboundDeep(chunk)),
                    ts,
                    ...(blocks ? { blocks } : {}),
                  })
                  .then(() => true)
                  // A full message can refuse the settle chunks too (#191,
                  // back-to-back msg_too_long). Closing a card needs only its
                  // id and status, so try once more with nothing else.
                  .catch(() =>
                    this.webClient
                      .apiCall('chat.stopStream', {
                        channel,
                        chunks: settle.flatMap((chunk) =>
                          chunk.type === 'task_update'
                            ? [
                                {
                                  id: chunk.id,
                                  status: chunk.status,
                                  title: chunk.title.slice(0, 60),
                                  type: 'task_update',
                                },
                              ]
                            : []
                        ),
                        ts,
                      })
                      .then(() => true)
                  )
                  .catch((settleError: unknown) => {
                    this.logger.warn(
                      { err: settleError },
                      '[harness] settling stop failed; open cards left as they were'
                    );
                    return false;
                  })
              : false;
          if (!settled) {
            await this.webClient
              .apiCall('chat.stopStream', { channel, ts })
              .catch(() => undefined);
          }
        }
        // The LAST message has no next one to carry the text a failed stop
        // held: it went out as a plain message, or it was lost while the turn
        // logged complete (#152).
        if (final && unflushedText.trim()) {
          this.logger.warn(
            { chars: unflushedText.length },
            '[harness] reply text the stop did not deliver; posting it plainly'
          );
          refusedText += unflushedText;
          unflushedText = '';
          await postRefusedText();
        }
      }
      // After stop: a short message is buffered until then, so before it the
      // stream may not have started and has no ts to take back.
      if (streamer.ts) {
        posted.push(streamer.ts);
      }
    };
    // Finalizes the current message and opens a new one that subsequent chunks
    // append to.
    const rotate = async (): Promise<void> => {
      if (refused) {
        await postRefusedText();
        return;
      }
      // Settle the outgoing message BEFORE stopping it: this is the caller's
      // only chance to finish cards it opened here, since the next append goes
      // to a message where those ids do not exist.
      rotating = true;
      try {
        for (const chunk of options.onRotate?.() ?? []) {
          await appendChunk(chunk);
        }
      } finally {
        rotating = false;
      }
      await stopStreamer({ final: false });
      await restartStreamer();
    };
    // Rotate to a fresh streamer before Slack expires the current one (see
    // STREAM_ROTATE_MS).
    const rotateIfStale = async (): Promise<void> => {
      // Posted messages don't expire.
      if (refused || Date.now() - streamStartedAt < STREAM_ROTATE_MS) {
        return;
      }
      await rotate();
    };
    // An expired or full message must not take the rest of the answer down
    // with it: the text goes again at the top of a new one.
    const sendReplyText = async (text: string): Promise<void> => {
      if (refused) {
        refusedText += text;
        currentTextChars += text.length;
        if (text.trim()) {
          textSincePlan = true;
        }
        schedulePlainFlush();
        return;
      }
      try {
        await sendText(text);
      } catch (error) {
        const full = String(error).includes(MESSAGE_FULL) && currentHasContent;
        if (!(full || String(error).includes(STREAM_EXPIRED))) {
          this.logger.warn(
            { err: error },
            '[harness] Slack refused the stream; reply continues as plain messages'
          );
          refused = true;
          structuredSupported = false;
          // `text` is in unflushedText, with whatever the refused flush held.
          refusedText = unflushedText;
          unflushedText = '';
          currentTextChars = refusedText.length;
          textSincePlan = Boolean(refusedText.trim());
          schedulePlainFlush();
          if (streamer.ts) {
            // Closing its cards, or they stay in progress (#242).
            const closing = closingChunks([]).map((chunk) =>
              filterOutboundDeep(chunk)
            );
            openCards.clear();
            await this.webClient
              .apiCall('chat.stopStream', {
                channel,
                ts: streamer.ts,
                ...(closing.length > 0 ? { chunks: closing } : {}),
              })
              .catch(() =>
                this.webClient.apiCall('chat.stopStream', {
                  channel,
                  ts: streamer.ts,
                })
              )
              .catch(() => undefined);
            posted.push(streamer.ts);
          }
          currentHasContent = false;
          return;
        }
        this.logger.warn(
          { err: error },
          full
            ? '[harness] streamed message full; text continues in a new message'
            : '[harness] stream expired; text continues in a new message'
        );
        // What onRotate settles the old message with rides on its stop; an
        // expired one takes nothing.
        const settle = options.onRotate?.();
        if (full) {
          await stopStreamer({ final: false, settle });
        } else if (streamer.ts) {
          posted.push(streamer.ts);
        }
        // `text` is in unflushedText, so the new message opens with it.
        await restartStreamer();
      }
    };
    // Reply text, split so no message passes MESSAGE_TEXT_CHARS: at a line
    // break in reach, else a space, else wherever it has to.
    const appendText = async (text: string): Promise<void> => {
      let rest = text;
      while (rest) {
        const room = Math.max(
          0,
          MESSAGE_TEXT_CHARS - currentTextChars - cardsCost()
        );
        if (rest.length <= room) {
          await sendReplyText(rest);
          return;
        }
        const head = rest.slice(0, room);
        const atLine = head.lastIndexOf('\n') + 1;
        const atWord = head.lastIndexOf(' ') + 1;
        let cut = room;
        if (atLine > room / 2) {
          cut = atLine;
        } else if (atWord > room / 2) {
          cut = atWord;
        } else if (currentTextChars > 0) {
          // Nothing worth cutting at in what's left: this message just ends.
          cut = 0;
        }
        if (cut > 0) {
          await sendReplyText(rest.slice(0, cut));
          rest = rest.slice(cut);
        }
        await rotate();
        rest = rest.replace(LEADING_BLANK_LINES, '');
      }
    };
    const filterReply = createStreamFilter();
    // Blank lines beside a card: the model ends a paragraph with "\n\n" before
    // calling a tool, and Slack drew that as an empty line between the text and
    // the card under it (and the same again above text that follows a card).
    // A text's trailing line breaks are held until more text follows, and
    // dropped when a card (or the end) comes instead; blank lines leading text
    // that follows a card are dropped too.
    let heldBreaks = '';
    let afterCard = true;
    const pushText = async (text: string): Promise<void> => {
      let body = heldBreaks + text;
      heldBreaks = '';
      if (afterCard) {
        body = body.replace(LEADING_BLANK_LINES, '');
        if (!body) {
          return;
        }
        afterCard = false;
      }
      const trailing = TRAILING_WHITESPACE.exec(body)?.[0] ?? '';
      if (trailing.includes('\n')) {
        heldBreaks = trailing;
        body = body.slice(0, -trailing.length);
      }
      if (body) {
        await appendText(body);
      }
    };
    const pushCard = async (card: StreamChunk): Promise<void> => {
      heldBreaks = '';
      afterCard = true;
      await appendChunk(card);
    };
    const iterator = chunks[Symbol.asyncIterator]();
    // Unset while a chunk is being handled, so the producer is never run ahead
    // of the appends (its card budget and onRotate must see them in order).
    let pending: Promise<IteratorResult<string | StreamChunk>> | undefined;
    let cutShort = false;
    let failedOutright = false;
    try {
      while (true) {
        pending ??= iterator.next();
        // Rotate on a deadline, not only when the next chunk arrives: a tool
        // that runs longer than the stream lives (a long `wait`)
        // sends nothing meanwhile, so the stream used to expire under its
        // in-flight card and the card's result landed in a dead message.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const next = await Promise.race([
          pending,
          new Promise<'rotate'>((resolve) => {
            timer = setTimeout(
              () => resolve('rotate'),
              Math.max(0, STREAM_ROTATE_MS - (Date.now() - streamStartedAt))
            );
          }),
        ]);
        clearTimeout(timer);
        if (next === 'rotate') {
          await rotateIfStale();
          continue;
        }
        pending = undefined;
        if (next.done) {
          break;
        }
        const chunk = next.value;
        await rotateIfStale();
        if (typeof chunk === 'string' || chunk.type === 'markdown_text') {
          const text = typeof chunk === 'string' ? chunk : chunk.text;
          // A progress line goes whole into a message with room for it.
          if (
            typeof chunk !== 'string' &&
            currentHasContent &&
            currentTextChars + cardsCost() + textCost(text) > MESSAGE_TEXT_CHARS
          ) {
            await rotate();
          }
          // A line with an underline has to be a rich_text block; streamed
          // markdown can't draw one (harness/underline).
          if (text && hasUnderline(text) && structuredSupported) {
            for (const part of splitUnderlines(text)) {
              if ('block' in part) {
                await pushCard({ blocks: [part.block], type: 'blocks' });
              } else if (part.markdown) {
                await pushText(filterReply.push(`${part.markdown}\n`));
              }
            }
            markContent();
            continue;
          }
          if (text) {
            await pushText(filterReply.push(text));
          }
          continue;
        }
        if (chunk.type === 'blocks' && chunk.fallback) {
          const { fallback, ...blocks } = chunk;
          await pushCard(blocks);
          // Refused now or latched text-only earlier: a card is part of the
          // answer, so its text form goes instead of nothing.
          if (!structuredSupported) {
            // No card landed between the texts, so keep the paragraph break
            // pushCard's blank-line trimming would eat.
            afterCard = !currentHasContent;
            await pushText(`\n\n${fallback}\n\n`);
          }
          continue;
        }
        await pushCard(chunk);
      }
    } catch (error) {
      // What for-await did on a throw: let the producer run its finally.
      if (!pending) {
        await iterator.return?.().catch(() => undefined);
      }
      // A turn cut mid-card would leave the card `in_progress`, drawn as
      // "Something went wrong": the stop closes it as done, unless the turn
      // failed outright.
      cutShort = true;
      failedOutright = options.showFailure?.(error) ?? false;
      throw error;
    } finally {
      // A block that never closed gives back the reply it held (#223).
      const unclosed = cutShort ? '' : filterReply.flush();
      if (unclosed.trim()) {
        await pushText(unclosed).catch((error: unknown) => {
          this.logger.warn(
            { err: error },
            '[harness] reply tail not streamed; posting it plainly'
          );
          refusedText += unclosed;
        });
      }
      if (refused) {
        // Cards still open are closed as done, unless the turn failed
        // outright; what a cut-short turn settles them with goes first.
        for (const chunk of (cutShort ? options.onRotate?.() : undefined) ??
          []) {
          if (chunk.type === 'task_update' && planOfCard.has(chunk.id)) {
            await plainCard(chunk);
          }
        }
        if (!failedOutright) {
          for (const plan of plainPlans) {
            for (const [id, task] of plan.tasks) {
              if (task.status !== 'complete') {
                plan.tasks.set(id, { ...task, status: 'complete' });
                plan.dirty = true;
              }
            }
          }
        }
        await postRefusedText();
      } else {
        // Cards that overflowed from a message with words in it end as an empty
        // "Thinking completed" of their own. A lone one stays: it is the steps
        // above the answer.
        const last = streamer;
        const overflow = () =>
          !(cutShort || hasWords() || currentHasFooter) && postedTs.length > 1;
        await stopStreamer({
          failed: failedOutright,
          final: true,
          settle: cutShort ? options.onRotate?.() : undefined,
        });
        if (last.ts && currentHasContent && overflow()) {
          wordless.push(last.ts);
          await deleteWordless();
        }
        if (refusedText.trim()) {
          await postRefusedText();
        }
      }
    }
    return postedTs;
  }
}
