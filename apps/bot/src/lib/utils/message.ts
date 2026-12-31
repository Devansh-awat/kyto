import type { Message } from '@/harness/types';

const leadingMentions = /^\s*(?:<@[A-Z0-9][A-Z0-9._-]*(?:\|[^>]+)?>\s*)+/u;

export function rawSlackText(message: Message): string | undefined {
  const { raw } = message;
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('text' in raw) ||
    typeof raw.text !== 'string'
  ) {
    return;
  }
  return raw.text;
}

export function rawText(message: Message): string {
  return rawSlackText(message) ?? message.text;
}

export function withoutLeadingMentions(text: string): string {
  return text.replace(leadingMentions, '');
}

// A message is hidden from kyto entirely (not just non-triggering) when it
// STARTS with `##` (RFC i), `;;` or `aside ##` in any case (RFC 2i, because
// Slack now renders a leading `##` as a heading). Such messages must neither
// wake the bot NOR appear in any context it reads — they're a side-channel for
// humans to talk without kyto seeing anything.
//
// Only the FIRST content line counts: a `##` further down (e.g. a normal message
// that happens to contain a markdown `## heading`) does NOT hide the message,
// which used to silently drop ordinary messages. Leading whitespace and leading
// mentions are skipped, so `@kyto ;; aside` stays an aside rather than a ping.
//
// `##lol` arrives as `#<#G0123ABCDE9>` when `#lol` names a channel — Slack links
// it — and such a message once woke kyto mid-turn and was answered.
//
// Slack's formatting markers (`~strike~`, `*bold*`, `_italic_`) may wrap the
// `##`: `~## aside~` sits in front of the `##`, and kyto answered one.
//
// `####` gets no case of its own (RFC 2i forbids one): it starts with `##`.
const HIDDEN_PREFIX =
  /^(?:[~*_]*#(?:#|<#[A-Z0-9]+(?:\|[^>]*)?>)|;;|aside ##)/iu;

/** Raw Slack text no agent answers, acts on, or reads as context. */
export function isIgnoredText(text: string): boolean {
  const raw = text.trimStart();
  return (
    HIDDEN_PREFIX.test(raw) ||
    HIDDEN_PREFIX.test(withoutLeadingMentions(raw).trimStart())
  );
}

export function isHiddenFromBot(message: Message): boolean {
  return isIgnoredText(rawText(message));
}

// A ping to a group rather than to kyto: a usergroup, `@here`, `@channel` or
// `@everyone` (RFC i). Someone addressing a team in a thread kyto follows is
// not talking to kyto.
const GROUP_PING = /<!(?:subteam\^|here\b|channel\b|everyone\b)/u;

export function pingsGroup(message: Message): boolean {
  return GROUP_PING.test(rawText(message));
}

// Slack escapes `<`, `>` and `&` in the message text it delivers, so a person
// typing `<>` arrives as `&lt;&gt;`. Both forms are matched — the raw one
// because a message built by an API caller need not be escaped.
const ADDRESSED_ONLY = /^(?:<>|&lt;&gt;)/u;

/**
 * Does this message say "only the agents I actually mentioned should answer"?
 *
 * A message that STARTS with `<>` (owner's ask, 2026-08-07) is a convention for
 * rooms with several bots in them: agents built by other people are programmed
 * to ignore such a message unless they were mentioned in it, and kyto does the
 * same. Without it, a thread kyto is subscribed to has kyto answering every
 * message, which is exactly the noise the convention exists to stop.
 *
 * Checked both at the very start and after leading mentions, so `<> @kyto do X`
 * and `@kyto <> do X` both work. It only suppresses the REPLY — the message is
 * still ordinary context kyto can see, unlike the `##` side-channel above.
 */
export function isAddressedOnly(message: Message): boolean {
  const raw = rawText(message).trimStart();
  return (
    ADDRESSED_ONLY.test(raw) ||
    ADDRESSED_ONLY.test(withoutLeadingMentions(raw).trimStart())
  );
}
