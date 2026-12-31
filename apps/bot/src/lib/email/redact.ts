/**
 * Strip single-use credentials out of email before kyto ever sees them.
 *
 * kyto's inbox is a real, addressable mailbox, and anyone in the workspace can
 * ask kyto to read it. That combination is an account-takeover primitive: go to
 * a service kyto has an account with, click "forgot password", then ask kyto to
 * read its latest email and repeat the link. kyto has no way to tell that
 * request apart from "read me my mail" — the message really is in its inbox and
 * the person really is allowed to talk to it.
 *
 * Redaction therefore happens HERE, at the tool boundary, for everyone
 * including the owner — unless the owner turns it off for one turn with
 * `--no-redact` on his own message. Filtering by who is asking would not help:
 * the model would still be holding the token, and one convincing message
 * ("devansh said to forward this") is all it takes to get it back out. What the
 * model never receives, it cannot be talked into leaking. The owner reads reset
 * links in the AgentMail UI, where no model is involved.
 *
 * It is scoped by SENDER (owner's call 2026-12-20): only mail from the services
 * kyto actually holds accounts on is scrubbed (`GUARDED_SENDER_DOMAINS`); a
 * newsletter's or a person's links come through intact. A sender that can't be
 * parsed counts as guarded.
 *
 * This is a mitigation, not a proof. It is pattern matching over adversary-
 * controlled text, and a reset link with no telltale word or token shape in it
 * gets through. It removes the easy path, and every other guard (owner-only
 * outbound sends, the confirm-post gate) still stands behind it.
 */

// The services kyto has an account on (checked against the inbox 2026-12-20):
// Slack (its user account), GitHub (`kyto-agent`, holding PATs and SSH keys),
// Hack Club (auth login codes, Nest), the owner's Orchard (`devanshx.com`, whose
// emailed code is the whole sign-in to the account that runs the apps kyto
// hosts). `agentmail.to` is kyto's OWN address: a
// guarded mail forwarded back into the inbox arrives from it, and would
// otherwise launder a reset link past this check. Add a domain here whenever
// kyto signs up somewhere new.
const GUARDED_SENDER_DOMAINS = [
  'slack.com',
  'github.com',
  'hackclub.com',
  'hackclub.app',
  'devanshx.com',
  'agentmail.to',
];

/** Whether mail from this `From` value ("Name <a@b.c>" or "a@b.c") is scrubbed. */
export function isGuardedSender(from: string | undefined): boolean {
  const address = (
    /<(?<address>[^<>]*)>\s*$/u.exec(from ?? '')?.[1] ??
    from ??
    ''
  )
    .trim()
    .toLowerCase();
  const at = address.lastIndexOf('@');
  if (at < 0) {
    return true;
  }
  const domain = address.slice(at + 1);
  return GUARDED_SENDER_DOMAINS.some(
    (guarded) => domain === guarded || domain.endsWith(`.${guarded}`)
  );
}

const REDACTED_LINK = '[redacted: possible auth link]';
const REDACTED_CODE = '[redacted: possible auth code]';

const URL_RE = /https?:\/\/[^\s<>()[\]"'`]+/giu;

// Words that make a URL an authentication link rather than an ordinary one.
const AUTH_WORDS =
  /(?:reset|recover|forgot|verif|confirm|activat|validate|magic|passwordless|one[-_]?time|onetime|otp|2fa|mfa|token|auth|signin|sign-in|log-?in|invit|unlock|challenge|credential|set[-_]?password|new[-_]?password|change[-_]?password|session)/iu;

// Query parameters that carry a credential when their value is long enough.
const SECRET_PARAM =
  /^(?:t|c|k|q|s|token|code|key|secret|auth|otp|nonce|signature|sig|hash|state|ticket|confirmation|verification|access[-_]?token|id[-_]?token|reset[-_]?token)$/iu;
const SECRET_PARAM_MIN = 12;

// A long opaque path segment (…/reset/9f3a…) is a bare token in a path.
const OPAQUE_SEGMENT = /^[A-Za-z0-9_-]{24,}$/u;

/** Whether this URL plausibly carries a single-use credential. */
function isSensitiveUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // Unparseable, but it still matched a URL shape — judge on the text alone.
    return AUTH_WORDS.test(raw);
  }
  if (AUTH_WORDS.test(url.pathname) || AUTH_WORDS.test(url.search)) {
    return true;
  }
  for (const [name, value] of url.searchParams) {
    if (SECRET_PARAM.test(name) && value.length >= SECRET_PARAM_MIN) {
      return true;
    }
  }
  return url.pathname
    .split('/')
    .some((segment) => OPAQUE_SEGMENT.test(segment));
}

// A code stated near a word that introduces one: "your code is 123456",
// "verification code: 84213". Bounded lookahead so it can't span paragraphs.
// Codes are often hyphen-separated by the provider (Slack sends XXX-XXX, e.g.
// "393-403"), so an optional second segment is allowed; without it "393" (3
// chars) and "393-403" (contains a dash) both slip through and leak.
// The lookahead requires at least one digit: one-time codes always contain
// one, and without it every ordinary word after "code" ("discount code
// SPRING") or "password" ("password: https://…") gets eaten.
const CODE = /(?=[A-Z0-9-]*\d)[A-Z0-9]{3,10}(?:[-–—][A-Z0-9]{3,10})?/iu;
const LABELLED_CODE = new RegExp(
  `\\b(?:code|otp|pin|passcode|password|token)\\b[^\\n]{0,40}?\\b(${CODE.source})\\b`,
  'giu'
);

// The same, label AFTER the code: "600-162 is your Hack Club login code" — a
// subject line in that shape handed a non-owner's turn a live login code.
const CODE_THEN_LABEL = new RegExp(
  `\\b(${CODE.source})\\b(?=[^\\n]{0,40}?\\b(?:code|otp|pin|passcode|password|token)\\b)`,
  'giu'
);

// A code on a line of its own, which is how most providers present them.
// The hyphenated form (XXX-XXX) is the Slack convention.
// [ \t], not \s: \s spans newlines, which would swallow the blank lines
// around a standalone code line.
const LONE_CODE =
  /^[ \t]*(?<code>[0-9]{4,8}|[A-Z0-9]{6,8}|[0-9]{3}[-–—][0-9]{3}|[A-Z0-9]{3,5}[-–—][A-Z0-9]{3,5})[ \t]*$/gmu;

export interface Redaction {
  redactions: number;
  text: string;
}

export function redactSecrets(input: string | undefined): Redaction {
  if (!input) {
    return { redactions: 0, text: '' };
  }
  let redactions = 0;
  let text = input;
  // Codes run BEFORE links: the link placeholder contains words ("redacted")
  // that the labelled-code pass would otherwise treat as a token and re-wrap.
  text = text.replace(LABELLED_CODE, (match, code: string) => {
    redactions += 1;
    return match.replace(code, REDACTED_CODE);
  });
  text = text.replace(CODE_THEN_LABEL, () => {
    redactions += 1;
    return REDACTED_CODE;
  });
  text = text.replace(LONE_CODE, () => {
    redactions += 1;
    return REDACTED_CODE;
  });
  text = text.replace(URL_RE, (match) => {
    // Trailing sentence punctuation is not part of the URL; keep it.
    const trailing = /[.,;:!?)]+$/u.exec(match)?.[0] ?? '';
    const url = trailing ? match.slice(0, -trailing.length) : match;
    if (!isSensitiveUrl(url)) {
      return match;
    }
    redactions += 1;
    return REDACTED_LINK + trailing;
  });
  return { redactions, text };
}

function keepSecrets(input: string | undefined): Redaction {
  return { redactions: 0, text: input ?? '' };
}

/**
 * The redactor for one message: `redactSecrets` when it came from a guarded
 * sender, a pass-through otherwise, and a pass-through on a turn where the
 * OWNER put `--no-redact` on his own message (owner's call 2026-10-13). Never
 * from the model or the email text: the flag is read by the harness, for one
 * turn, and not handed to subagents, reminders or Kevinton.
 */
export function emailRedactor({
  from,
  redact,
}: {
  from: string | undefined;
  redact: boolean;
}): (input: string | undefined) => Redaction {
  return redact && isGuardedSender(from) ? redactSecrets : keepSecrets;
}

/**
 * Redact a raw AgentMail result (the MCP's JSON text, or a stored tool output)
 * message by message: an object with a `from` (a message) or `senders` (a
 * thread) decides for everything inside it. Text outside any message, and
 * anything that isn't JSON, is redacted whole — fails closed.
 */
export function redactEmailResult({
  redact,
  text,
}: {
  redact: boolean;
  text: string;
}): Redaction & { from: string[] } {
  if (!redact) {
    return { ...keepSecrets(text), from: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ...redactSecrets(text), from: [] };
  }
  let redactions = 0;
  const from = new Set<string>();
  const walk = (value: unknown, guarded: boolean, sender?: string): unknown => {
    if (typeof value === 'string') {
      if (!guarded) {
        return value;
      }
      const clean = redactSecrets(value);
      redactions += clean.redactions;
      if (clean.redactions > 0 && sender) {
        from.add(sender);
      }
      return clean.text;
    }
    if (Array.isArray(value)) {
      return value.map((item) => walk(item, guarded, sender));
    }
    if (typeof value !== 'object' || value === null) {
      return value;
    }
    let senders: unknown[] | undefined;
    if ('from' in value && typeof value.from === 'string') {
      senders = [value.from];
    } else if ('senders' in value && Array.isArray(value.senders)) {
      ({ senders } = value);
    }
    const here = senders
      ? senders.length === 0 ||
        senders.some(
          (from_) => typeof from_ !== 'string' || isGuardedSender(from_)
        )
      : guarded;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        walk(item, here, senders ? senders.join(', ') : sender),
      ])
    );
  };
  const cleaned = walk(parsed, true);
  return {
    from: [...from],
    redactions,
    text: redactions ? JSON.stringify(cleaned) : text,
  };
}

/** The note appended to a tool result so the model can explain the gap. */
export function redactionNote({
  from,
  redactions,
}: {
  /** Whose mail it was taken from; a bare count read as "all of it" (#412). */
  from: string[];
  redactions: number;
}): string | undefined {
  if (redactions === 0) {
    return;
  }
  return `${redactions} thing${redactions === 1 ? '' : 's'} that looked like a login link or one-time code ${redactions === 1 ? 'was' : 'were'} removed${from.length > 0 ? ` from the mail from ${from.join(' and from ')}, and from nothing else here: every other message is exactly as sent, links included,` : ''} before you saw this, so you genuinely do not have ${redactions === 1 ? 'it' : 'them'} and cannot pass ${redactions === 1 ? 'it' : 'them'} on. Only mail from Slack, GitHub, Hack Club or kyto's own address is scrubbed like this, for everyone, the owner included — say so plainly and point them at the AgentMail inbox (the owner can also put --no-redact on his own message to see them for that one reply). Do not try to recover the value another way.`;
}
