// Chat SDK Slack ids are `slack:CHANNEL` or `slack:CHANNEL:TS`. These convert to
// the raw Slack channel id (C123…) the Web API expects, and back.

// Slack channel ids start with C (public), G (private/group) or D (DM).
const RAW_SLACK_CHANNEL_ID = /^[CGD][A-Z0-9]+$/u;
// Slack renders a channel mention as `<#C123ABC|name>`; users/models often paste
// that, or a bare `#C123ABC`, when they mean a channel.
const SLACK_CHANNEL_MENTION = /^<#(?<channelId>[CGD][A-Z0-9]+)(?:\|[^>]*)?>$/u;

// Slack renders a user mention as `<@U123ABC>`; models and users paste that, a
// bare `@U123ABC`, or the raw id when naming someone.
const SLACK_USER_MENTION = /^<@(?<userId>[UW][A-Z0-9]+)(?:\|[^>]*)?>$/u;
const RAW_SLACK_USER_ID = /^[UW][A-Z0-9]+$/u;

/**
 * Normalize the shapes a user reference arrives in into a raw Slack user id.
 * Returns null for anything that cannot be one (a display name, say) so callers
 * can reject it rather than silently storing a permission entry that never
 * matches.
 */
export function toRawSlackUserId(user: string): string | null {
  const trimmed = user.trim();
  const mention = trimmed.match(SLACK_USER_MENTION);
  if (mention?.[1]) {
    return mention[1];
  }
  const raw = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  return RAW_SLACK_USER_ID.test(raw) ? raw : null;
}

export function toRawSlackChannelId(id: string): string {
  return id.startsWith('slack:') ? (id.split(':')[1] ?? id) : id;
}

/**
 * True only for a bare raw Slack channel id (C…/G…/D…). Used to reject a value
 * that is really a message TIMESTAMP (`1785…`) or a user id before it reaches
 * the Web API, where the mistake surfaces as a cryptic `channel_not_found` —
 * sometimes only AFTER a human has clicked Confirm on a queued post.
 */
export function isRawSlackChannelId(id: string): boolean {
  return RAW_SLACK_CHANNEL_ID.test(id);
}

/**
 * Normalize any channel reference a model may supply — a raw C…/G…/D… id, a
 * `<#C123|name>`/`#C123` mention, or a Chat SDK `slack:CHANNEL[:TS]` id — into a
 * raw Slack channel id. Returns null for anything that cannot be one (most
 * importantly a message TIMESTAMP), so a caller can reject it before it reaches
 * the Web API as `channel_not_found` — sometimes only AFTER a human clicked
 * Confirm on a queued post.
 */
export function normalizeSlackChannelArg(value: string): string | null {
  const trimmed = value.trim();
  const mention = trimmed.match(SLACK_CHANNEL_MENTION);
  if (mention?.[1]) {
    return mention[1];
  }
  let raw = trimmed;
  if (raw.startsWith('slack:')) {
    raw = raw.split(':')[1] ?? '';
  } else if (raw.startsWith('#')) {
    raw = raw.slice(1);
  }
  return RAW_SLACK_CHANNEL_ID.test(raw) ? raw : null;
}

// Normalize the many shapes a channel reference arrives in (a Chat SDK id, a raw
// `C123` id, a `<#C123|name>` mention, or a bare `#C123`) into a Chat SDK
// `slack:CHANNEL` id. Throws only when the value can't be a Slack channel at all.
export function toChatSlackChannelId(channelId: string): string {
  const trimmed = channelId.trim();

  if (trimmed.startsWith('slack:') && trimmed.split(':').length === 2) {
    return trimmed;
  }

  const mention = trimmed.match(SLACK_CHANNEL_MENTION);
  if (mention) {
    return `slack:${mention[1]}`;
  }

  const raw = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if (RAW_SLACK_CHANNEL_ID.test(raw)) {
    return `slack:${raw}`;
  }

  throw new Error(
    `${channelId} is not a Slack channel id. Use a value like C123456 or slack:C123456.`
  );
}

// `https://<workspace>.slack.com/archives/C123/p1777084846201899[?thread_ts=…]`,
// and Enterprise Grid's `<workspace>.enterprise.slack.com` (#115).
const SLACK_PERMALINK =
  /^https:\/\/(?:[a-z0-9-]+\.)+slack\.com\/archives\/(?<channel>[CGD][A-Z0-9]+)\/p(?<seconds>\d{10})(?<micros>\d{6})(?:[/?#]|$)/u;
const SLACK_TS = /^\d{10}\.\d{6}$/u;
const DOTTED_MESSAGE_PATH = /(?<path>\/archives\/[^/?#]+\/p\d{10})\./u;

/**
 * Search hits can carry the ts dot in the path (`p1796649142.027269`), which
 * Slack opens at the wrong time and `parseSlackPermalink` rejects (#451).
 */
export function withoutTsDot(url: string): string {
  return url.replace(DOTTED_MESSAGE_PATH, '$<path>');
}

/**
 * The channel, message ts and thread of a Slack message permalink, or null.
 * Models copying these by hand turned `p1777485207073979` into
 * `1777485207.077397` and swapped one channel for another, and every read came
 * back `thread_not_found`.
 */
export function parseSlackPermalink(
  url: string
): { channelId: string; threadTs: string; ts: string } | null {
  const match = url.trim().match(SLACK_PERMALINK);
  if (!(match?.[1] && match[2] && match[3])) {
    return null;
  }
  const ts = `${match[2]}.${match[3]}`;
  const threadTs = new URL(url.trim()).searchParams.get('thread_ts');
  return {
    channelId: match[1],
    threadTs: threadTs && SLACK_TS.test(threadTs) ? threadTs : ts,
    ts,
  };
}
