import { lookup } from 'node:dns/promises';
import type { GatheredResult } from '@/lib/agent/carryover';
import logger from '@/lib/logger';
import { checkPublicUrl, publicFetchFollowed } from '@/lib/public-url';

// A link in a reply that nothing in the turn contains was made up by the model:
// asked for a page's link, kyto opened the right one and then posted a tidier
// address it had never opened, which was dead (#424). Such a link is tried
// before it is posted (owner's call 2026-12-24); a dead one becomes the address
// kyto really opened, or goes. Links from a tool, the thread or the prompt are
// left alone and cost nothing.

// What all the checks of one turn may hold its reply up for, together.
const MAX_WAIT_MS = 3000;
// An unfinished `[` or address this long is not a link.
const MAX_HELD_CHARS = 2000;
const REMOVED = '(dead link removed)';

const URL_CHARS = String.raw`(?:[^\s<>"'\x60|\\\[\]{}()]|\([^\s()<>]*\))`;
const URL_IN_TEXT = new RegExp(`https?://${URL_CHARS}+`, 'giu');
const LINK = new RegExp(
  [
    String.raw`\[(?<label>[^\]\n]{1,300})\]\((?<target>https?://(?:[^\s()]|\([^\s()]*\))+)(?:\s+"[^"\n]*")?\)`,
    String.raw`<(?<slackTarget>https?://[^\s>|]+)(?:\|(?<slackLabel>[^>\n]*))?>`,
    `(?<bare>https?://${URL_CHARS}+)`,
  ].join('|'),
  'giu'
);
// The end of the text so far, when a link may still be arriving in it.
const UNFINISHED = [
  /\[[^\]\n]{0,300}$/u,
  /\[[^\]\n]{1,300}\](?:\((?:[^\s()]|\([^\s()]*\))*(?:\([^\s()]*|\s+"[^"\n]*"?)?)?$/u,
  /<(?:h[^>\n]*)?$/iu,
  new RegExp(`https?://${URL_CHARS}*(?:\\([^\\s()<>]*)?$`, 'iu'),
  /\bh(?:t(?:t(?:p(?:s?(?::\/?)?)?)?)?)?$/iu,
];
const TRAILING = /[.,;:!?*_~…]+$/u;

// An API's base address answers 401 or 404 to a plain visit and is right all
// the same; Slack's own links open only for a signed-in member.
const NOT_CHECKABLE =
  /^https?:\/\/(?:api\.|[^/]*\.slack\.com|slack\.com|(?:[^/]*\.)?example\.(?:com|org|net)\b)|\/(?:api|v\d+)(?:\/|$)/iu;
// "https://yourname.hackclub.app" shows a shape, not a page.
const PLACEHOLDER =
  /your|\/(?:my|you|user|username|name|owner|org|repo|foo|x{2,})(?=[/._-]|$)|\b(?:example|placeholder)\b/iu;
const GITHUB_REPO =
  /^https?:\/\/(?:www\.)?github\.com\/(?<repo>[^/]+\/[^/]+)/iu;
const GITHUB_RETRY_MS = 400;

type Verdict = 'alive' | 'dead' | 'unknown';

/** One address in the form two spellings of it share. */
function canonical(url: string): string {
  return url
    .replace(TRAILING, '')
    .replace(/#.*$/u, '')
    .replace(/^https?:\/\/(?:www\.)?/iu, '')
    .replace(/^[^/?]+/u, (host) => host.toLowerCase())
    .replace(/\/(?=\?|$)/u, '');
}

const urlsIn = (text: string): string[] =>
  (text.match(URL_IN_TEXT) ?? []).map((url) => url.replace(TRAILING, ''));

async function isUnknownHost(url: string): Promise<boolean> {
  try {
    await lookup(new URL(url).hostname);
    return false;
  } catch (error) {
    // Anything else (a DNS server that didn't answer) says nothing about it.
    return error instanceof Error && 'code' in error
      ? error.code === 'ENOTFOUND'
      : false;
  }
}

export async function tryLink({
  signal,
  url,
}: {
  signal: AbortSignal;
  url: string;
}): Promise<Verdict> {
  const status = async (): Promise<number> => {
    const { response } = await publicFetchFollowed(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; kyto-slack-bot)' },
      signal,
    });
    await response.body?.cancel();
    return response.status;
  };
  try {
    let code = await status();
    if (code === 404 && GITHUB_REPO.test(url)) {
      // GitHub now and then answers one 404 for a page that is there (#179).
      await Bun.sleep(GITHUB_RETRY_MS);
      code = await status();
    }
    return code === 401 || code === 404 || code === 410 ? 'dead' : 'alive';
  } catch {
    return (await isUnknownHost(url)) ? 'dead' : 'unknown';
  }
}

export interface LinkGuard {
  /** Whatever was held back, checked. */
  flush: () => Promise<string>;
  /** The text that can go out now; a link still arriving is held back. */
  push: (chunk: string) => Promise<string>;
  /** Whatever was held back, as it is. */
  release: () => string;
}

export function createLinkGuard({
  known,
  results,
  threadId,
  tryUrl = tryLink,
}: {
  /** Everything the model was given: the thread, the prompt, the rules. */
  known: () => string;
  /** This turn's tool calls so far. */
  results: () => GatheredResult[];
  threadId: string;
  tryUrl?: typeof tryLink;
}): LinkGuard {
  let held = '';
  // All that has gone out: whether a link sits inside code depends on it.
  let written = '';
  let waitLeft = MAX_WAIT_MS;
  let given: string | undefined;
  const seen = new Set<string>();
  // Addresses kyto itself opened, as written.
  const opened = new Map<string, string>();
  const mentioned = new Map<string, string>();
  let read = 0;

  const gather = () => {
    if (given === undefined) {
      given = known();
      for (const url of urlsIn(given)) {
        seen.add(canonical(url));
      }
    }
    const all = results();
    for (const { input, output } of all.slice(read)) {
      const asked = JSON.stringify(input) ?? '';
      const got = JSON.stringify(output) ?? '';
      const failed = /"success":\s*false/u.test(got);
      for (const url of urlsIn(got)) {
        mentioned.set(canonical(url), url);
        seen.add(canonical(url));
      }
      const final = /final ?url\W{1,6}(?<url>https?:\/\/[^\s"\\]+)/iu.exec(
        got
      )?.[1];
      for (const url of [...urlsIn(asked), ...(final ? [final] : [])]) {
        seen.add(canonical(url));
        if (!failed) {
          opened.set(canonical(url), url);
        }
      }
    }
    read = all.length;
  };

  /** The address the model most likely meant: a longer or shorter form of it. */
  const realOne = (dead: string): string | undefined => {
    const isLonger = (key: string) => key.startsWith(`${dead}/`);
    const byLength = (a: string, b: string) => a.length - b.length;
    const [fromOpened] = [...opened.keys()].filter(isLonger).sort(byLength);
    if (fromOpened) {
      return opened.get(fromOpened);
    }
    const longer = [...mentioned.keys()].filter(isLonger);
    if (longer.length === 1 && longer[0]) {
      return mentioned.get(longer[0]);
    }
    const parent = [...opened.keys()]
      .filter((key) => key.includes('/') && dead.startsWith(`${key}/`))
      .sort(byLength)
      .at(-1);
    return parent ? opened.get(parent) : undefined;
  };

  const judge = async (url: string): Promise<Verdict> => {
    if (
      NOT_CHECKABLE.test(url) ||
      PLACEHOLDER.test(url) ||
      !checkPublicUrl(url).ok ||
      waitLeft <= 0
    ) {
      return 'unknown';
    }
    const verdict = await Promise.race([
      tryUrl({ signal: AbortSignal.timeout(waitLeft), url }),
      // A DNS lookup takes no signal.
      Bun.sleep(waitLeft).then((): Verdict => 'unknown'),
    ]);
    if (verdict !== 'dead') {
      return verdict;
    }
    // What the turn is about can be unreachable to a stranger: a private repo
    // kyto works in is a 404, a domain someone wants to buy doesn't resolve.
    const [host = ''] = canonical(url).split('/');
    const subject =
      GITHUB_REPO.exec(url)?.[1] ??
      (canonical(url) === host ? host : undefined);
    const isTheirs =
      subject !== undefined &&
      [given ?? '', JSON.stringify(results())].some((text) =>
        text.toLowerCase().includes(subject.toLowerCase())
      );
    return isTheirs ? 'unknown' : 'dead';
  };

  const isInCode = (before: string): boolean => {
    const fences = before.match(/^\s*```/gmu)?.length ?? 0;
    const line = before.slice(before.lastIndexOf('\n') + 1);
    return fences % 2 === 1 || (line.match(/`/gu)?.length ?? 0) % 2 === 1;
  };

  /** What to write for one link, or undefined to leave it. */
  const replacement = async (
    match: RegExpMatchArray
  ): Promise<string | undefined> => {
    const { bare, label, slackLabel, slackTarget, target } = match.groups ?? {};
    const url = (target ?? slackTarget ?? bare ?? '').replace(
      bare ? TRAILING : /$^/u,
      ''
    );
    gather();
    if (seen.has(canonical(url)) || (await judge(url)) !== 'dead') {
      seen.add(canonical(url));
      return;
    }
    const real = realOne(canonical(url));
    logger.info(
      { real, threadId, url },
      '[links] a link nothing had returned is dead; fixed it in the reply'
    );
    const tail = bare ? bare.slice(url.length) : '';
    const name = label ?? slackLabel;
    if (!name) {
      return `${real ?? REMOVED}${tail}`;
    }
    const namesItself =
      canonical(name.replace(/[`*_]/gu, '')) === canonical(url);
    if (real) {
      const shown = namesItself ? real.replace(/^https?:\/\//u, '') : name;
      return `[${shown}](${real})`;
    }
    return namesItself ? REMOVED : name;
  };

  const check = async (text: string): Promise<string> => {
    const matches = [...text.matchAll(LINK)].filter(
      (match) => !isInCode(written + text.slice(0, match.index))
    );
    const started = Date.now();
    const changes = await Promise.all(matches.map(replacement));
    waitLeft -= Date.now() - started;
    let out = '';
    let from = 0;
    for (const [index, match] of matches.entries()) {
      const change = changes[index];
      if (change !== undefined) {
        out += text.slice(from, match.index) + change;
        from = match.index + match[0].length;
      }
    }
    written += text;
    return out + text.slice(from);
  };

  const take = (): string => {
    const text = held;
    held = '';
    return text;
  };

  return {
    flush: () => check(take()),
    push: async (chunk) => {
      const text = take() + chunk;
      const starts = UNFINISHED.map((pattern) => text.search(pattern)).filter(
        (at) => at !== -1
      );
      const cut = Math.min(text.length, ...starts);
      const isTooLong = text.length - cut > MAX_HELD_CHARS;
      held = isTooLong ? '' : text.slice(cut);
      return await check(isTooLong ? text : text.slice(0, cut));
    },
    release: take,
  };
}

/** A turn's stream with the links in its reply text checked. */
export async function* withCheckedLinks<T extends object>({
  guard,
  source,
}: {
  guard: LinkGuard;
  source: AsyncIterable<string | T>;
}): AsyncGenerator<string | T> {
  try {
    for await (const item of source) {
      const text =
        typeof item === 'string' ? await guard.push(item) : await guard.flush();
      if (text) {
        yield text;
      }
      if (typeof item !== 'string') {
        yield item;
      }
    }
  } catch (error) {
    const rest = guard.release();
    if (rest) {
      yield rest;
    }
    throw error;
  }
  const rest = await guard.flush();
  if (rest) {
    yield rest;
  }
}
