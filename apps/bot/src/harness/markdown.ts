// Slack mrkdwn ↔ markdown conversion for the custom harness.
//
// Outbound replies are posted as native Block Kit `markdown` blocks, so no
// markdown→mrkdwn conversion is needed anymore. Inbound, Slack delivers
// mrkdwn (`*bold*`, `<url|label>`, `&amp;` escapes) which the model should see
// as regular markdown.

const FENCE = /^\s*(?:```|~~~)/u;

function decodeEntities(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

// `<...>` tokens: links (`<url>`/`<url|label>`), mentions (`<@U…>`, `<#C…>`),
// and specials (`<!here>`). Mentions/specials pass through untouched — the
// agent's annotateMentions handles them later.
const ANGLE_TOKEN = /<(?<target>[^<>|]+)(?:\|(?<label>[^<>]*))?>/gu;

function convertAngleTokens(text: string): string {
  return text.replace(ANGLE_TOKEN, (whole, target: string, label?: string) => {
    if (/^[@#!]/u.test(target)) {
      return whole;
    }
    if (/^(?:https?|mailto):/iu.test(target)) {
      return label ? `[${label}](${target})` : target;
    }
    return whole;
  });
}

// Inline styles outside code spans: *bold* → **bold**, ~strike~ → ~~strike~~.
// Slack's mrkdwn has no italic/underscore ambiguity worth chasing here.
function convertInlineStyles(line: string): string {
  const parts = line.split(/(?<code>`[^`]*`)/u);
  return parts
    .map((part, index) => {
      if (index % 2 === 1) {
        return part;
      }
      return part
        .replace(
          /(?<before>^|\s)\*(?<text>[^*\n]+)\*(?=\s|$|[.,!?;:])/gu,
          '$1**$2**'
        )
        .replace(
          /(?<before>^|\s)~(?<text>[^~\n]+)~(?=\s|$|[.,!?;:])/gu,
          '$1~~$2~~'
        );
    })
    .join('');
}

// The info strings a model tags a fence with. Anything else after an opening
// fence is the first line of the code: Slack's composer writes
// "```some text\nmore```", and a markdown block reads "some text" as the
// language and drops it — a reply that echoed a message lost its first line,
// and the closing fence glued to the last line left a stray "```" (#78).
const FENCE_LANGUAGES = new Set(
  'bash c cpp c++ cs csharp css csv diff dockerfile go graphql html http ini java javascript js json json5 jsonc jsx kotlin lua makefile markdown md nginx php plaintext powershell ps1 py python rb regex ruby rust scss sh shell sql svelte swift text toml ts tsx txt typescript vue xml yaml yml zsh'.split(
    ' '
  )
);
const PLAIN_TAGS = new Set(['text', 'txt', 'plaintext']);
const FENCE_OPEN = /^(?<indent>\s*)(?<fence>```|~~~)(?<rest>.*)$/u;
const FENCE_ONLY = /^\s*(?:```|~~~)\s*$/u;

// The prompt forbids em dashes, yet a model still slips them in, so outbound
// text gets them rewritten as the prompt asks: a comma. Never inside code.
function withoutEmDashes(line: string): string {
  if (!line.includes('\u2014')) {
    return line;
  }
  return line
    .split(/(?<code>`[^`]*`)/u)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part
            .replace(/^(?<indent>\s*)\u2014\s*/u, '$1')
            .replace(/\s*\u2014\s*$/u, ',')
            .replace(/\s*\u2014\s*/gu, ', ')
            .replace(/,\s*(?<mark>[,.;:!?)])/gu, '$1')
    )
    .join('');
}

// A Slack markdown block draws a table only at the top level with a blank line
// around it; nested in a list item it showed as raw pipes.
const TABLE_ROW = /^\s*\|.*\|\s*$/u;

/**
 * A line-by-line rewriter of code fences into the shape a CommonMark parser
 * reads the way Slack's own mrkdwn does: text after an opening fence goes on its
 * own line (unless it is a known language and `slack` is off — Slack mrkdwn has
 * no languages at all), and a closing fence glued to the end of a line gets a
 * line of its own. Stateful, so a caller can feed it complete lines as they
 * arrive. Outbound (`slack` off) it also drops em dashes and lifts tables to
 * the top level, outside code only.
 */
export function createFenceNormalizer({ slack }: { slack: boolean }): {
  line: (line: string) => string;
} {
  let open = false;
  let previous = '';
  const prose = (line: string): string => {
    if (slack) {
      return line;
    }
    const before = previous;
    previous = line;
    const afterTable = TABLE_ROW.test(before);
    if (TABLE_ROW.test(line)) {
      return `${afterTable || !before.trim() ? '' : '\n'}${line.trim()}`;
    }
    const text = withoutEmDashes(line);
    return afterTable && line.trim() ? `\n${text}` : text;
  };
  return {
    line(line) {
      if (open) {
        if (FENCE_ONLY.test(line)) {
          open = false;
          return line;
        }
        const glued = /^(?<body>.*\S)\s*(?:```|~~~)\s*$/u.exec(line);
        if (glued) {
          open = false;
          return `${glued[1]}\n\`\`\``;
        }
        return line;
      }
      const match = FENCE_OPEN.exec(line);
      if (!match) {
        return prose(line);
      }
      previous = '';
      const [, indent = '', fence = '```', rest = ''] = match;
      const info = rest.trim();
      const oneLine = /^(?<body>.*\S)\s*(?:```|~~~)$/u.exec(info);
      if (oneLine) {
        // A model that flattened "```text\nline\nline```" onto one line leaves
        // its plain-text tag as the first word; it is a tag, not output. Only
        // those tags: `go`, `python`, `sh`... are commands people type, and
        // "```go test ./...```" must keep its `go`.
        const [word = '', ...words] = (oneLine[1] ?? '').split(/\s+/u);
        const tagged =
          !slack && words.length > 0 && PLAIN_TAGS.has(word.toLowerCase());
        return tagged
          ? `${indent}${fence}${word}\n${words.join(' ')}\n${fence}`
          : `${indent}${fence}\n${oneLine[1]}\n${fence}`;
      }
      open = true;
      if (!info || (!slack && FENCE_LANGUAGES.has(info.toLowerCase()))) {
        return line;
      }
      return `${indent}${fence}\n${info}`;
    },
  };
}

export function mrkdwnToMarkdown(text: string): string {
  const fences = createFenceNormalizer({ slack: true });
  const lines = decodeEntities(text)
    .split('\n')
    .map((line) => fences.line(line))
    .join('\n')
    .split('\n');
  let inFence = false;
  const out = lines.map((line) => {
    if (FENCE.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) {
      return line;
    }
    return convertInlineStyles(convertAngleTokens(line));
  });
  return out.join('\n');
}

// Broadcast/control-mention tokens (`<!channel>`, `<!here>`, `<!everyone>`) and
// user-group pings (`<!subteam^ID|name>`). Anyone but the owner is not allowed
// to make kyto ping the whole channel, so we downgrade these to inert plaintext
// (`@channel`, or the group's own name) that renders but never notifies.
const BROADCAST_TOKEN = /<!(?<audience>channel|here|everyone)(?:\|[^<>]*)?>/gu;
const SUBTEAM_TOKEN = /<!subteam\^[^<>|]+(?:\|(?<label>[^<>]*))?>/gu;

/**
 * Did the author actually ask to ping a whole channel or user group?
 *
 * Used to tell "this message would have notified everyone and we defanged it"
 * apart from an ordinary message, so the first case can be offered to the owner
 * as a real decision instead of being silently downgraded while the model
 * believes it pinged the room.
 */
export function hasBroadcastToken(text: string): boolean {
  BROADCAST_TOKEN.lastIndex = 0;
  SUBTEAM_TOKEN.lastIndex = 0;
  return BROADCAST_TOKEN.test(text) || SUBTEAM_TOKEN.test(text);
}

/**
 * Strip broadcast pings from text so it can no longer notify a whole channel or
 * user group. Used to gate `@channel`/`@here`/`@everyone` to the owner only.
 */
export function neutralizeBroadcast(text: string): string {
  return text
    .replace(BROADCAST_TOKEN, (_whole, kind: string) => `@${kind}`)
    .replace(SUBTEAM_TOKEN, (_whole, label?: string) =>
      label ? `@${label}` : 'the group'
    );
}

// Inbound, the agent is shown every mention ANNOTATED — `<@U085KKYFA6Q>` is
// rewritten to `@devansh (U085KKYFA6Q)` so the model can read who is who
// (see lib/agent/mentions). Models then reasonably copy that exact form back
// when they want to mention someone, and Slack renders it as literal text: the
// person is named but never pinged. Observed twice in one thread — "@devansh
// (U085KKYFA6Q):" and "@gork2 (U09NCF07DP1)" — both reported as "failed to
// mention me properly".
//
// So the annotation is REVERSED on the way out. Bounded to one line and to a
// real Slack id shape (U/W/B + 4+ upper-alnum) so ordinary prose that happens to
// end in a parenthesis can't be swallowed; the display name is discarded because
// `<@ID>` renders the current one.
const ANNOTATED_MENTION = /@[^\n]{1,80}?\s*\((?<userId>[UWB][A-Z0-9]{4,})\)/gu;

/**
 * Turn the annotated mentions the model was SHOWN back into real Slack mention
 * tokens, so a mention the model wrote actually pings. Fenced code is left
 * alone: an id inside a code block is being quoted, not addressed.
 */
export function restoreAnnotatedMentions(text: string): string {
  const lines = text.split('\n');
  let inFence = false;
  return lines
    .map((line) => {
      if (FENCE.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) {
        return line;
      }
      return line.replace(
        ANNOTATED_MENTION,
        (_whole, id: string) => `<@${id}>`
      );
    })
    .join('\n');
}

/**
 * The same strip, applied to every string inside a Block Kit payload. A block's
 * `text` notifies exactly like message text does, so a broadcast token smuggled
 * into a block would sail past the plain-text gate. Walks the structure rather
 * than regexing the serialized JSON, so an escaped quote in a token's label
 * can't corrupt the payload.
 */
export function neutralizeBroadcastDeep<T>(value: T): T {
  if (typeof value === 'string') {
    return neutralizeBroadcast(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => neutralizeBroadcastDeep(item)) as T;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key,
        neutralizeBroadcastDeep(nested),
      ])
    ) as T;
  }
  return value;
}

/**
 * Close any dangling markdown a mid-stream cut left open (unbalanced code
 * fence, inline code, bold or strikethrough) so a posted chunk renders clean.
 * Replaces the chat-sdk's StreamingMarkdownRenderer push/finish healing.
 */
export function healMarkdown(markdown: string): string {
  let text = markdown.trimEnd();
  if (openFenceLanguage(text) !== null) {
    text = `${text}\n\`\`\``;
  }
  // Balance inline markers outside fenced code, cheapest-first.
  const outside = stripFencedCode(text);
  for (const marker of ['`', '**', '~~'] as const) {
    if (countOccurrences(outside, marker) % 2 === 1) {
      text = `${text}${marker}`;
    }
  }
  return text;
}

/** The open fence's language if `text` ends inside a fenced block, else null. */
function openFenceLanguage(text: string): string | null {
  let open: string | null = null;
  for (const line of text.split('\n')) {
    const match = /^\s*(?:```|~~~)(?<rest>.*)$/u.exec(line);
    if (match) {
      open = open === null ? (match[1] ?? '').trim() : null;
    }
  }
  return open;
}

function stripFencedCode(text: string): string {
  const kept: string[] = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      kept.push(line);
    }
  }
  // Also drop inline code spans so their contents can't unbalance markers.
  return kept.join('\n').replace(/`[^`\n]*`/gu, '');
}

function countOccurrences(text: string, marker: string): number {
  let count = 0;
  let index = text.indexOf(marker);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(marker, index + marker.length);
  }
  return count;
}

// Slack's `markdown` block auto-links a bare URL by running to the next
// whitespace, and it does not stop at a markdown delimiter. So
// `**Live: https://kyto.dino.icu/jacob-cv/**` linked to
// `https://kyto.dino.icu/jacob-cv/*` — the closing bold marker was eaten INTO
// the href — and a URL touching an inline code span linked to
// ``https://…/pull/14`Add``. Both were reported as "links lead to the wrong
// page", which is the real cost: the text reads right and the click 404s.
//
// A URL adjacent to `*`, `_`, `~` or a backtick is therefore rewritten as an
// explicit `[url](url)`, which gives Slack an unambiguous boundary. Only the
// ambiguous ones: a plain bare URL still posts bare, because Slack unfurls
// those (canvas/file/message/profile previews) and an explicit link loses that.
// `[` and `]` are excluded so the regex cannot run from an explicit link's
// label straight through into its target — that made the rewrite non-idempotent.
const URL_IN_TEXT = /https?:\/\/[^\s<>[\]]+/gu;
// The markdown delimiters Slack absorbs. `]` and `)` are excluded on purpose —
// they are how an already-explicit link ends.
const AMBIGUOUS_EDGE = /[*_~`]/u;

// "[forms.hackclub.com/tty.](https://forms.hackclub.com/tty.)": the sentence's
// full stop went inside the link, and the click 404s (#331).
const LINK_ENDING_IN_PUNCTUATION =
  /\[(?<label>[^\]\n]*)\]\((?<url>https?:\/\/[^)\s]*?)(?<punctuation>[.,;:!]+)\)/gu;

function trimLinkEnds(line: string): string {
  return line
    .split(/(?<code>`[^`\n]*`)/u)
    .map((segment, index) =>
      index % 2 === 1
        ? segment
        : segment.replace(
            LINK_ENDING_IN_PUNCTUATION,
            (match, label: string, url: string, stop: string) => {
              if (
                label.endsWith(stop) &&
                url.endsWith(label.slice(0, -stop.length))
              ) {
                return `[${label.slice(0, -stop.length)}](${url})${stop}`;
              }
              // "Apple Inc." really does link to `…/Apple_Inc.`
              return label.endsWith('.') || url.includes('.wikipedia.org/')
                ? match
                : `[${label}](${url})`;
            }
          )
    )
    .join('');
}

function trimUrlEdge(url: string): { rest: string; url: string } {
  let end = url.length;
  while (end > 0 && AMBIGUOUS_EDGE.test(url[end - 1] as string)) {
    end -= 1;
  }
  return { rest: url.slice(end), url: url.slice(0, end) };
}

function disambiguateLine(line: string): string {
  // Split on inline code spans so a URL quoted inside one is left alone, but
  // resolve every neighbor against the WHOLE line: the reported case was a URL
  // at the end of a segment whose next character is the opening backtick of the
  // following span, which is invisible from inside the segment.
  const segments = line.split(/(?<code>`[^`\n]*`)/u);
  const out: string[] = [];
  let cursor = 0;
  for (const [index, segment] of segments.entries()) {
    const start = cursor;
    cursor += segment.length;
    if (index % 2 === 1) {
      out.push(segment);
      continue;
    }
    out.push(
      segment.replace(URL_IN_TEXT, (match, offset: number) => {
        // Already an explicit link target (`](url)`) or a Slack angle token —
        // both carry their own boundary already.
        const at = start + offset;
        const before = line.slice(Math.max(0, at - 2), at);
        if (before.endsWith('](') || before.endsWith('<')) {
          return match;
        }
        const { rest, url } = trimUrlEdge(match);
        const after = line[at + match.length] ?? '';
        if (!(url && (rest !== '' || AMBIGUOUS_EDGE.test(after)))) {
          return match;
        }
        return `[${url}](${url})${rest}`;
      })
    );
  }
  return out.join('');
}

/**
 * Give Slack an unambiguous boundary for any bare URL that touches a markdown
 * delimiter, so the delimiter cannot end up inside the href.
 *
 * Fenced code is skipped — a URL in a code block is being quoted, not linked.
 * Idempotent: the URL inside an existing `[label](url)` is preceded by `](` and
 * skipped, and the rewritten form's own label ends at `]`, which is not an
 * ambiguous edge.
 */
export function disambiguateBareUrls(text: string): string {
  const lines = text.split('\n');
  let inFence = false;
  return lines
    .map((line) => {
      if (FENCE.test(line)) {
        inFence = !inFence;
        return line;
      }
      return inFence ? line : disambiguateLine(trimLinkEnds(line));
    })
    .join('\n');
}
