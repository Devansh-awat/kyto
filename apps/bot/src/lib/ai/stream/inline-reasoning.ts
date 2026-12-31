// Split inline chain-of-thought out of a model's TEXT stream.
//
// A well-behaved provider reports reasoning in its own channel
// (`reasoning_content` / `reasoning`), which the SDK turns into reasoning parts
// and renderStream shows in a Thinking card. Some upstreams don't: the model
// wraps its thinking in `<think>…</think>` and it arrives as ordinary content.
// Kyto then posted it as the reply — a public thread got several messages of raw
// deliberation ("What are my honest critiques?", "Need to provide opinions…")
// before the actual answer, which is both noise and a small leak of how kyto
// reasons about the people in the room.
//
// The harder case (2026-12-20, DeepSeek on the Vercel gateway): asked about a
// bug where ANOTHER bot leaked `<think>` blocks, the model reasoned about think
// tags, wrote a `</think>` inside its own reasoning, and the gateway ended the
// reasoning channel right there. The rest of its deliberation — and then its
// real `</think>` — arrived as text, and three messages of reasoning went out.
// A tag can't be trusted in either direction once the model is TALKING about
// tags, and text streamed live can't be taken back. So: once a step's reasoning
// or text mentions a think tag, the rest of that step's text is HELD and judged
// whole when the step ends — everything before the last real closing tag was
// reasoning. A tag next to a backtick or quote, or inside a code fence, is a
// mention (`` `</think>` ``, `"</think>"`), never structure.

const TAG = /<(?<slash>\/?)(?<name>think|thinking|reasoning)\s*>/giu;
const HAS_TAG = /<\/?(?<name>think|thinking|reasoning)\s*>/iu;
// `</reasoning>` is the longest tag we look for; nothing shorter than a complete
// tag ever needs to be held back further than this.
const MAX_TAG_LENGTH = 12;
const FENCE = '```';
// A tag right next to one of these is being quoted, not used. DeepSeek V4.1
// writes a quoted `</think>` as the SAME special token as the real one, so no
// server can tell them apart by token id; the quotes are the only evidence
// (measured on sglang#48791: also skipping quote-wrapped tags cut reasoning
// truncations from 55 to 4 of 185 without shortening answers).
const QUOTES = new Set(['`', '"', "'"]);

export interface SplitResult {
  /** Content that was inside a thinking tag. */
  reasoning: string;
  /** Content to show the user. */
  text: string;
}

const EMPTY: SplitResult = { reasoning: '', text: '' };

/**
 * How much of the tail might be the start of a tag that has not fully arrived?
 *
 * A trailing `<…` with no `>` yet qualifies, bounded by MAX_TAG_LENGTH so a
 * stray `<` in prose (`a < b`) delays at most a few characters, and `<@U123>` —
 * which has its `>` — is never held. Backticks right before it (or ending the
 * buffer) are held too: they decide whether a tag that follows is a mention.
 */
function heldBackLength(buffer: string): number {
  let start = buffer.length;
  const open = buffer.lastIndexOf('<');
  if (
    open !== -1 &&
    buffer.indexOf('>', open) === -1 &&
    buffer.length - open <= MAX_TAG_LENGTH
  ) {
    start = open;
  }
  while (start > 0 && buffer[start - 1] === '`') {
    start -= 1;
  }
  return buffer.length - start;
}

function countFences(text: string): number {
  return text.split(FENCE).length - 1;
}

interface Tag {
  close: boolean;
  end: number;
  index: number;
}

/** Tags that are structure, not a mention in code. */
function structuralTags(text: string, fenceOpen: boolean): Tag[] {
  const tags: Tag[] = [];
  for (const match of text.matchAll(TAG)) {
    const index = match.index ?? 0;
    const end = index + match[0].length;
    const inFence = (countFences(text.slice(0, index)) % 2 === 1) !== fenceOpen;
    if (
      inFence ||
      QUOTES.has(text[index - 1] ?? '') ||
      QUOTES.has(text[end] ?? '')
    ) {
      continue;
    }
    tags.push({ close: match[1] === '/', end, index });
  }
  return tags;
}

/**
 * Judge a held stretch of text as a whole. The LAST real closing tag ends the
 * reasoning (an earlier one may be the model writing a tag mid-thought), and a
 * real opening tag after it starts reasoning that never ended.
 */
function resolveHeld(text: string, fenceOpen: boolean): SplitResult {
  const tags = structuralTags(text, fenceOpen);
  const lastClose = tags.findLast((tag) => tag.close);
  const start = lastClose?.end ?? 0;
  const reasoning = lastClose
    ? text.slice(0, lastClose.index).replace(TAG, '')
    : '';
  const open = tags.find((tag) => !tag.close && tag.index >= start);
  if (open) {
    return {
      reasoning: reasoning + text.slice(open.end),
      text: text.slice(start, open.index),
    };
  }
  return { reasoning, text: text.slice(start) };
}

export function createInlineReasoningSplitter() {
  let pending = '';
  let held = '';
  let holding = false;
  let reasoningTail = '';
  let releasedFences = 0;

  const startHolding = () => {
    holding = true;
    held += pending;
    pending = '';
  };

  const release = (text: string): SplitResult => {
    releasedFences += countFences(text);
    return { reasoning: '', text };
  };

  const endStep = (): SplitResult => {
    const rest = held + pending;
    const fenceOpen = releasedFences % 2 === 1;
    held = '';
    pending = '';
    holding = false;
    reasoningTail = '';
    const result = resolveHeld(rest, fenceOpen);
    releasedFences += countFences(result.text);
    return result;
  };

  return {
    /**
     * The provider's own reasoning channel. A think tag in it means the model is
     * reasoning ABOUT tags, so its split of reasoning from text is suspect for
     * the rest of the step.
     */
    noteReasoning(chunk: string): void {
      const seen = reasoningTail + chunk;
      reasoningTail = seen.slice(-MAX_TAG_LENGTH);
      if (!holding && HAS_TAG.test(seen)) {
        startHolding();
      }
    },
    /** Feed one text delta; returns the visible text that is safe to send now. */
    push(chunk: string): SplitResult {
      if (holding) {
        held += chunk;
        return EMPTY;
      }
      pending += chunk;
      const tag = HAS_TAG.exec(pending);
      if (tag) {
        let cut = tag.index;
        while (cut > 0 && pending[cut - 1] === '`') {
          cut -= 1;
        }
        const text = pending.slice(0, cut);
        pending = pending.slice(cut);
        startHolding();
        return release(text);
      }
      const hold = heldBackLength(pending);
      const text = pending.slice(0, pending.length - hold);
      pending = pending.slice(pending.length - hold);
      return release(text);
    },
    /**
     * End of a step (or the start of its tool calls): judge whatever was held.
     * An unterminated `<think>` means everything after it was reasoning —
     * emitting it as the reply is exactly the failure this module exists to
     * prevent, so it stays classified as reasoning.
     */
    endStep,
    flush: endStep,
  };
}
