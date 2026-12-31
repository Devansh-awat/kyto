import { z } from 'zod';
import { stopChannelTurns } from '@/lib/agent/turns';
import { bot, slack, userBot } from '@/lib/chat';
import logger from '@/lib/logger';
import { toRawSlackChannelId } from '@/lib/slack/ids';

// RFC 2i "Agent Rule Tags": restrictions a channel puts on agents through its
// topic and description (Slack's `purpose`). A tag is the text between `!--`
// and `--!`, in normal characters or in Unicode tag characters (U+E0020–
// U+E007F, ASCII + 0xE0000). Only the four names below exist, matched
// case-sensitively; anything else between the markers is ignored (and shown
// by `!rfc`), because acting on an unknown or misspelt tag would let anyone
// invent rules. Tags only RESTRICT: none grants anything, and none overrides
// `@kyto !stop` or the usergroup-ping rule.

const MEMBERS_TAG = 'no-agents-as-members';
export const READS_TAG = 'no-agent-reads';
const SUBSCRIPTIONS_TAG = 'no-agent-thread-subscriptions';
const NO_AGENTS_TAG = 'no-agents';

type Rule = typeof MEMBERS_TAG | typeof READS_TAG | typeof SUBSCRIPTIONS_TAG;
type Tag = Rule | typeof NO_AGENTS_TAG;

const TAGS: readonly Tag[] = [
  MEMBERS_TAG,
  READS_TAG,
  SUBSCRIPTIONS_TAG,
  NO_AGENTS_TAG,
];
// What `no-agents` means is FIXED to this version of the RFC: a tag added to
// the canvas later must not silently widen it.
const NO_AGENTS_MEANS: readonly Rule[] = [
  MEMBERS_TAG,
  READS_TAG,
  SUBSCRIPTIONS_TAG,
];

const TAG_CHAR_OFFSET = 0xe_00_00;
const TAG_CHAR_LOW = 0xe_00_20;
const TAG_CHAR_HIGH = 0xe_00_7f;
const ANY_TAG_CHAR = /[\u{E0000}-\u{E007F}]/u;
const ALL_TAG_CHARS = /[\u{E0000}-\u{E007F}]/gu;
// The content can't itself contain `!--`, so `!-- !--no-agents--!` still finds
// the real tag (and the first `!--` is reported as never closed).
const TAG_PATTERN = /!--(?<body>(?:(?!!--)[\s\S])*?)--!/gu;

const CACHE_TTL_MS = 2 * 60 * 1000;
const POLL_INTERVAL_MS = 10 * 60 * 1000;
const LIST_PAGE = 200;
const MAX_LIST_PAGES = 50;

type Field = 'topic' | 'description';
type Form = 'normal' | 'unicode';

export interface FoundTag {
  field: Field;
  form: Form;
  tag: Tag;
}

export interface IgnoredTag {
  field: Field;
  form: Form;
  text: string;
  why: string;
}

export interface ChannelTags {
  channelId: string;
  /** Why the metadata couldn't be read, when `known` is false. */
  error?: string;
  found: FoundTag[];
  ignored: IgnoredTag[];
  isDm: boolean;
  /** False when the topic and description couldn't be read: the tags are
   * UNKNOWN, not absent, and anything that needs their absence (joining) is
   * refused. */
  known: boolean;
  rules: ReadonlySet<Rule>;
}

/** The text as normal characters (tag characters dropped), plus, when it has
 * any, its tag characters decoded to ASCII with every other character a break
 * so two separate invisible runs can't merge into one tag. */
function forms(text: string): { form: Form; value: string }[] {
  const out: { form: Form; value: string }[] = [
    { form: 'normal', value: text.replace(ALL_TAG_CHARS, '') },
  ];
  if (!ANY_TAG_CHAR.test(text)) {
    return out;
  }
  let decoded = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    decoded +=
      code >= TAG_CHAR_LOW && code <= TAG_CHAR_HIGH
        ? String.fromCodePoint(code - TAG_CHAR_OFFSET)
        : '\n';
  }
  out.push({ form: 'unicode', value: decoded });
  return out;
}

function isTag(name: string): name is Tag {
  return (TAGS as readonly string[]).includes(name);
}

function whyIgnored(name: string): string {
  const lowered = name.toLowerCase();
  if (isTag(lowered.trim()) && name !== name.trim()) {
    return 'spaces inside the markers';
  }
  if (isTag(lowered)) {
    return 'wrong case (tags are lowercase)';
  }
  return name ? 'unknown tag' : 'empty tag';
}

/** The tags in one topic or description, and what sat between markers but isn't one. */
export function parseRuleTags({
  field,
  text,
}: {
  field: Field;
  text: string;
}): { found: FoundTag[]; ignored: IgnoredTag[] } {
  const found: FoundTag[] = [];
  const ignored: IgnoredTag[] = [];
  for (const { form, value } of forms(text)) {
    for (const match of value.matchAll(TAG_PATTERN)) {
      const name = match[1] ?? '';
      if (isTag(name)) {
        found.push({ field, form, tag: name });
      } else {
        ignored.push({ field, form, text: match[0], why: whyIgnored(name) });
      }
    }
    if (value.replace(TAG_PATTERN, '').includes('!--')) {
      ignored.push({
        field,
        form,
        text: '!--',
        why: 'opening `!--` with no closing `--!`',
      });
    }
  }
  return { found, ignored };
}

/** The rules a set of tags puts in force (`no-agents` stands for its fixed three). */
function rulesFor(tags: Iterable<Tag>): Set<Rule> {
  const rules = new Set<Rule>();
  for (const tag of tags) {
    if (tag === NO_AGENTS_TAG) {
      for (const rule of NO_AGENTS_MEANS) {
        rules.add(rule);
      }
    } else {
      rules.add(tag);
    }
  }
  return rules;
}

function isDmId(channelId: string): boolean {
  return channelId.startsWith('D');
}

function dmTags(channelId: string): ChannelTags {
  return {
    channelId,
    found: [],
    ignored: [],
    isDm: true,
    known: true,
    rules: new Set(),
  };
}

function unknownTags({
  channelId,
  error,
}: {
  channelId: string;
  error: string;
}): ChannelTags {
  return {
    channelId,
    error,
    found: [],
    ignored: [],
    isDm: false,
    known: false,
    rules: new Set(),
  };
}

export interface ChannelMetadata {
  id?: string;
  is_im?: boolean;
  is_mpim?: boolean;
  purpose?: { value?: string };
  topic?: { value?: string };
}

/** Tags from a `conversations.info` / `users.conversations` channel object. */
export function tagsFromChannel(channel: ChannelMetadata): ChannelTags {
  const channelId = channel.id ?? '';
  // DMs and group DMs have no topic or description, so no tag applies there.
  if (channel.is_im || channel.is_mpim || isDmId(channelId)) {
    return dmTags(channelId);
  }
  const found: FoundTag[] = [];
  const ignored: IgnoredTag[] = [];
  for (const [field, value] of [
    ['topic', channel.topic?.value],
    ['description', channel.purpose?.value],
  ] as const) {
    const parsed = parseRuleTags({ field, text: value ?? '' });
    found.push(...parsed.found);
    ignored.push(...parsed.ignored);
  }
  return {
    channelId,
    found,
    ignored,
    isDm: false,
    known: true,
    rules: rulesFor(found.map((entry) => entry.tag)),
  };
}

// --- per-channel cache -------------------------------------------------------

const cache = new Map<string, { at: number; tags: ChannelTags }>();

export function rememberChannelTags(tags: ChannelTags): void {
  cache.set(tags.channelId, { at: Date.now(), tags });
}

/** Drop a channel's cached tags (its topic or description changed). */
export function forgetChannelTags(channelId: string): void {
  cache.delete(toRawSlackChannelId(channelId));
}

/**
 * A channel's tags, from the cache while fresh. Never throws: a channel whose
 * metadata can't be read comes back `known: false`.
 */
export async function channelTags(
  channelId: string,
  { refresh = false }: { refresh?: boolean } = {}
): Promise<ChannelTags> {
  const channel = toRawSlackChannelId(channelId);
  if (!channel || isDmId(channel)) {
    return dmTags(channel);
  }
  const cached = cache.get(channel);
  if (!refresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.tags;
  }
  // As the app, then as kyto's user account: a private channel only one of
  // them is in is readable by that one alone.
  let tags = unknownTags({ channelId: channel, error: 'no Slack client' });
  for (const client of [
    slack.webClient,
    ...(slack.userAccountId ? [slack.requireUserAccountClient()] : []),
  ]) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: stops at the first that answers.
      const info = await client.conversations.info({ channel });
      if (info.channel) {
        tags = tagsFromChannel({ ...info.channel, id: channel });
        break;
      }
      tags = unknownTags({ channelId: channel, error: 'no channel in reply' });
    } catch (error) {
      tags = unknownTags({
        channelId: channel,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  rememberChannelTags(tags);
  return tags;
}

// --- what each rule allows ---------------------------------------------------
// Each `…Refusal` returns undefined when allowed, else a sentence for the
// person or the model saying which tag blocks it.

const where = "this channel's topic or description has";

/** Whether kyto may join (or be added to and stay in) a channel. Unknown tags
 * count AGAINST joining: kyto must not join to find out. */
export function joinRefusalFor(tags: ChannelTags): string | undefined {
  if (tags.isDm) {
    return;
  }
  if (!tags.known) {
    return `couldn't read that channel's topic and description (${tags.error ?? 'unknown error'}), so kyto won't join it: an agent may not join a channel to find out whether it's allowed to.`;
  }
  if (tags.rules.has(MEMBERS_TAG)) {
    return `${where} \`!--${MEMBERS_TAG}--!\` (RFC 2i), so kyto never joins it.`;
  }
}

export async function joinRefusal(
  channelId: string
): Promise<string | undefined> {
  return joinRefusalFor(await channelTags(channelId, { refresh: true }));
}

/** Whether kyto may act (post, react, run a reminder…) in a channel at all. */
export function memberRefusalFor(tags: ChannelTags): string | undefined {
  if (tags.rules.has(MEMBERS_TAG)) {
    return `${where} \`!--${MEMBERS_TAG}--!\` (RFC 2i), so kyto doesn't act in it.`;
  }
}

export async function memberRefusal(
  channelId: string
): Promise<string | undefined> {
  return memberRefusalFor(await channelTags(channelId));
}

/** Whether kyto may subscribe to (follow) threads in a channel. */
export function subscriptionRefusalFor(tags: ChannelTags): string | undefined {
  if (tags.rules.has(SUBSCRIPTIONS_TAG)) {
    return `${where} \`!--${SUBSCRIPTIONS_TAG}--!\` (RFC 2i), so kyto can't follow threads here; mention it each time instead.`;
  }
}

export async function subscriptionRefusal(
  channelId: string
): Promise<string | undefined> {
  return subscriptionRefusalFor(await channelTags(channelId));
}

/**
 * Whether message CONTENT from `channelId` (one thread when `threadTs` is set,
 * else the channel) may be read for a turn running in `currentChannelId` /
 * `currentThreadTs`. Metadata (name, topic, description) is never restricted.
 *
 * Invoked there, kyto may read its own thread — unless subscriptions are also
 * forbidden, when only the messages that mention it are readable, and that
 * filter is `contextAllowed`, applied to the thread kyto replays.
 */
export function readRefusalFor({
  currentChannelId,
  currentThreadTs,
  tags,
  threadTs,
}: {
  currentChannelId?: string;
  currentThreadTs?: string;
  tags: ChannelTags;
  threadTs?: string;
}): string | undefined {
  if (!tags.rules.has(READS_TAG)) {
    return;
  }
  const invokedHere =
    Boolean(currentChannelId && currentThreadTs) &&
    toRawSlackChannelId(currentChannelId ?? '') === tags.channelId;
  if (invokedHere && tags.rules.has(SUBSCRIPTIONS_TAG)) {
    return `${where} \`!--${READS_TAG}--!\` and \`!--${SUBSCRIPTIONS_TAG}--!\` (RFC 2i): kyto may read only the messages here that mention it.`;
  }
  if (invokedHere && threadTs === currentThreadTs) {
    return;
  }
  if (invokedHere) {
    return `${where} \`!--${READS_TAG}--!\` (RFC 2i): kyto may read only the thread it was asked in.`;
  }
  return `${where} \`!--${READS_TAG}--!\` (RFC 2i), so kyto doesn't read its messages.`;
}

export async function readRefusal({
  channelId,
  currentChannelId,
  currentThreadTs,
  threadTs,
}: {
  channelId: string;
  currentChannelId?: string;
  currentThreadTs?: string;
  threadTs?: string;
}): Promise<string | undefined> {
  return readRefusalFor({
    currentChannelId,
    currentThreadTs,
    tags: await channelTags(channelId),
    threadTs,
  });
}

/**
 * Whether one message of the thread kyto was invoked in may go into its
 * context: when the channel has BOTH `no-agent-reads` and
 * `no-agent-thread-subscriptions`, only one that mentions kyto directly.
 * (Ignored `##`/`;;`/`aside ##` text is dropped separately, `isIgnoredText`.)
 */
export function contextAllowed({
  kytoIds,
  tags,
  text,
}: {
  kytoIds: readonly string[];
  tags: ChannelTags;
  text: string;
}): boolean {
  if (tags.rules.has(READS_TAG) && tags.rules.has(SUBSCRIPTIONS_TAG)) {
    return kytoIds.some((id) => text.includes(`<@${id}`));
  }
  return true;
}

// --- no-agents-as-members: leaving --------------------------------------------

// Channels kyto already said its one leave line in, this process. Losing it on
// a restart costs at most one repeat line, and only if kyto is somehow back in.
const announcedLeave = new Set<string>();

/**
 * Leave a channel tagged `no-agents-as-members`, as the app and (when it is
 * configured) kyto's user account, saying why once. Messages are not read.
 */
export async function leaveTaggedChannel(channelId: string): Promise<void> {
  const channel = toRawSlackChannelId(channelId);
  // Only from inside: `chat:write.public` would let the app post its line into
  // a public channel only the user account is in.
  const appIsMember = await slack.webClient.conversations
    .info({ channel })
    .then((info) => info.channel?.is_member === true)
    .catch(() => false);
  if (appIsMember && !announcedLeave.has(channel)) {
    announcedLeave.add(channel);
    await slack.webClient.chat
      .postMessage({
        channel,
        text: `Leaving: ${where} \`!--${MEMBERS_TAG}--!\`.`,
      })
      .catch((error: unknown) => {
        logger.warn({ channel, error }, '[rule-tags] leave line failed');
      });
  }
  await slack.webClient.conversations
    .leave({ channel })
    .catch((error: unknown) => {
      logger.warn({ channel, error }, '[rule-tags] app leave failed');
    });
  if (slack.userAccountId) {
    await slack
      .requireUserAccountClient()
      .conversations.leave({ channel })
      .catch((error: unknown) => {
        logger.warn({ channel, error }, '[rule-tags] account leave failed');
      });
  }
  stopChannelTurns({ channelId: channel, source: MEMBERS_TAG });
  logger.info({ channel }, `[rule-tags] left (${MEMBERS_TAG})`);
}

/**
 * Leave the channel if it carries `no-agents-as-members`. True when kyto must
 * not act there (it just left).
 */
export async function enforceMembership(
  channelId: string,
  { refresh = false }: { refresh?: boolean } = {}
): Promise<boolean> {
  const tags = await channelTags(channelId, { refresh });
  if (!tags.rules.has(MEMBERS_TAG)) {
    return false;
  }
  await leaveTaggedChannel(tags.channelId);
  return true;
}

// What `client.counts` answers: the Slack client's own list of its user's
// conversations. The enterprise refuses `users.conversations` to the account's
// browser session, so this is how its channels are listed.
const countsSchema = z.object({
  channels: z.array(z.object({ id: z.string() })).default([]),
});

/**
 * Refresh the tags of every channel either kyto is in and leave any tagged
 * `no-agents-as-members`. Slack sends no topic event for a channel the app
 * isn't in, and a tag can land while nobody talks to kyto, so this runs on a
 * timer. The app's listing carries each topic and description; the account's
 * channels the app isn't in are looked up one by one (cached).
 */
async function pollChannelTags(): Promise<number> {
  let left = 0;
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each page needs the cursor of the one before.
    const reply = await slack.webClient.users.conversations({
      cursor,
      exclude_archived: true,
      limit: LIST_PAGE,
      types: 'public_channel,private_channel',
    });
    for (const channel of reply.channels ?? []) {
      const tags = tagsFromChannel(channel);
      seen.add(tags.channelId);
      rememberChannelTags(tags);
      if (memberRefusalFor(tags)) {
        // biome-ignore lint/performance/noAwaitInLoops: one at a time, within Slack's rate limits.
        await leaveTaggedChannel(tags.channelId);
        left += 1;
      }
    }
    cursor = reply.response_metadata?.next_cursor || undefined;
    if (!cursor) {
      break;
    }
  }
  if (!slack.userAccountId) {
    return left;
  }
  const counts = countsSchema.parse(
    await slack.requireUserAccountClient().apiCall('client.counts')
  );
  for (const { id } of counts.channels) {
    if (seen.has(id) || isDmId(id)) {
      continue;
    }
    // biome-ignore lint/performance/noAwaitInLoops: one at a time, within Slack's rate limits.
    if (await enforceMembership(id)) {
      left += 1;
    }
  }
  return left;
}

/**
 * Keep every channel kyto is in checked: on a topic or description change
 * (either kyto's connection), when either kyto is added to a channel, and on
 * a timer for the changes no event reports.
 */
export function startRuleTags(): void {
  const enforce = (channelId: string) =>
    enforceMembership(channelId, { refresh: true }).catch((error: unknown) => {
      logger.warn({ channelId, error }, '[rule-tags] check failed');
    });
  for (const target of [bot, userBot]) {
    target?.onTopicChange(async ({ channelId }) => {
      forgetChannelTags(channelId);
      await enforce(channelId);
    });
  }
  bot.onMemberJoinedChannel(async ({ channelId, userId }) => {
    if (userId === slack.botUserId || userId === slack.userAccountId) {
      await enforce(channelId);
    }
  });
  const poll = () => {
    pollChannelTags().catch((error: unknown) => {
      logger.warn({ error }, '[rule-tags] poll failed');
    });
  };
  poll();
  setInterval(poll, POLL_INTERVAL_MS).unref();
}

// --- the `!rfc` diagnostic ----------------------------------------------------

const EXPLAIN: Record<Rule, string> = {
  [MEMBERS_TAG]: "won't join, leaves, and takes no action here",
  [READS_TAG]:
    'reads no messages here (when invoked here: the invoking message and its thread only)',
  [SUBSCRIPTIONS_TAG]:
    'never follows a thread here; answers direct mentions only',
};

/** What `!rfc` answers: the tags here, where each came from, the rules in
 * force, and anything ignored. */
export function rfcReport(tags: ChannelTags): string {
  if (tags.isDm) {
    return '*RFC 2i tags*\nThis is a DM: DMs have no topic or description, so no tags apply.';
  }
  if (!tags.known) {
    return `*RFC 2i tags*\nCouldn't read this channel's topic and description (${tags.error ?? 'unknown error'}), so the tags are unknown.`;
  }
  const lines = ['*RFC 2i tags in this channel*'];
  if (tags.found.length === 0) {
    lines.push('• none');
  }
  for (const entry of tags.found) {
    lines.push(
      `• \`!--${entry.tag}--!\` in the ${entry.field} (${entry.form === 'unicode' ? 'Unicode tag characters' : 'normal characters'})`
    );
  }
  lines.push('*Rules in force*');
  const both = tags.rules.has(READS_TAG) && tags.rules.has(SUBSCRIPTIONS_TAG);
  const inForce = NO_AGENTS_MEANS.filter((rule) => tags.rules.has(rule));
  if (inForce.length === 0) {
    lines.push('• none');
  }
  for (const rule of inForce) {
    const text =
      both && rule === READS_TAG
        ? 'reads no messages here except the ones that mention it directly'
        : EXPLAIN[rule];
    lines.push(`• \`${rule}\`: ${text}`);
  }
  if (tags.ignored.length > 0) {
    lines.push('*Ignored*');
    for (const entry of tags.ignored) {
      const form = entry.form === 'unicode' ? ' (Unicode tag characters)' : '';
      lines.push(
        `• \`${entry.text}\` in the ${entry.field}${form}: ${entry.why}`
      );
    }
  }
  lines.push(
    'Messages starting with `##`, `;;` or `aside ##` are never answered or read.'
  );
  return lines.join('\n');
}
