// A model that means to stay quiet is supposed to CALL the `skip` tool. Some
// write the word instead — and then the whole "reply" is the bare token, which
// got posted to the thread as a message reading `skip`, followed by a usage
// footer. Seen three times in a row on subagent wake turns, where "call skip
// instead of posting filler" is exactly what the prompt asks for.
//
// Only an entire reply that is nothing but the token counts. Someone asking kyto
// to "skip the first step" gets a reply containing the word, and that must post
// normally — so this deliberately does NOT strip a trailing `skip` off real prose.
const BARE_SKIP =
  /^\s*(?:`{1,3})?\s*skip(?:\s*\(\s*\))?\s*[.!]?\s*(?:`{1,3})?\s*$/iu;
// "skip, just a thanks." (#59): the token, punctuation, then the reason on the
// same line. Only for a reply that ran no tool, so a real "skip: the first two
// files are generated" at the end of some work still posts.
const SKIP_WITH_REASON = /^\s*skip(?:\s*[,:;]|\s+[-–—])\s[^\n]{1,100}$/iu;
const SKIP_START = /^\s*(?:`{1,3})?\s*s(?:k(?:i(?:p.*)?)?)?$/isu;
// The longest text either pattern accepts, with room for the whitespace.
const MAX_SKIP_CHARS = 120;

export function isBareSkipText(
  text: string,
  { usedTools }: { usedTools: boolean }
): boolean {
  // An EMPTY reply is a failed attempt that must fall back to another model, not
  // a deliberate silence, so it must not match here.
  if (!text.trim()) {
    return false;
  }
  return BARE_SKIP.test(text) || (!usedTools && SKIP_WITH_REASON.test(text));
}

/**
 * Whether a reply still being written may yet turn out to be a written skip:
 * until it can't, nothing may show that kyto is answering.
 */
export function couldBeSkipText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length <= MAX_SKIP_CHARS &&
    !trimmed.includes('\n') &&
    (/^`{0,3}$/u.test(trimmed) || SKIP_START.test(trimmed))
  );
}
