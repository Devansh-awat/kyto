import nodePath from 'node:path';
import type { SandboxContext } from '@repo/ai';
import { tool } from 'ai';
import { extractText, getDocumentProxy } from 'unpdf';
import { z } from 'zod';
import type { ThreadHandle as Thread } from '@/harness/thread';
import { slack } from '@/lib/chat';
import logger from '@/lib/logger';
import { publicFetch, publicFetchFollowed } from '@/lib/public-url';
import {
  mayReadChannel,
  PRIVATE_CHANNEL_REFUSAL,
} from '@/lib/slack/channel-access';
import { toRawSlackChannelId } from '@/lib/slack/ids';
import { errorMessage } from '@/lib/utils/error';

// One part of a page. A longer page is read in parts via `offset`: a hard cut
// with no way past it had kyto "summarising" legal pages from their first 20k
// characters (Microsoft's services agreement is ~124k).
const MAX_CONTENT_CHARS = 20_000;
// Read at most this much of the body: an unbounded read of a multi-gigabyte URL
// would OOM the bot.
const MAX_BODY_BYTES = 5 * 1024 * 1024;
// A bot wall (Cloudflare 401/403) or a JavaScript shell with almost no text is
// refetched through Jina's reader, which renders the page: OpenAI's policy pages
// came back as a 403 or a ~10 KB script shell to every route but that one
// (issue #70). Only the URL goes to Jina, never anything from Slack.
const READER_PREFIX = 'https://r.jina.ai/';
const SHELL_MAX_TEXT_CHARS = 2000;
// A wiki or CMS answers a missing page with 200 and a "doesn't exist" body;
// kyto read DokuWiki's "This topic does not exist yet" as the page (#94). Only
// a SHORT page saying so counts — a long one is a real page quoting the words.
const SOFT_404_MAX_CHARS = 3000;
const SOFT_404 =
  /\b(?:this (?:topic|page) does not exist yet|page not found|404 not found|the page you requested (?:could not be found|does not exist)|there is currently no text in this page)\b/iu;
// A captcha or "checking your browser" page, sometimes served with a 200: it
// was read as the page, or sent kyto through one mirror after another (#224).
const HUMAN_CHECK =
  /performing security verification|verify(?:ing)? (?:that )?you are (?:a )?human|checking (?:if the site connection is secure|your browser before)|just a moment\.\.\.|enable javascript and cookies to continue|complete the (?:captcha|security check)|maybe requiring captcha|unusual traffic from your (?:computer )?network|attention required! \| cloudflare/iu;
const GITHUB_HOSTS = new Set(['github.com', 'raw.githubusercontent.com']);
const GITHUB_RETRY_MS = 1000;
const CACHE_FILL_SLACK_MS = 5000;
// The start of a saved page shown inline, so the model can tell at once
// whether it got the right document.
const SAVED_PREVIEW_CHARS = 1500;
const HTML_ENTITIES: Record<string, string> = {
  '&#39;': "'",
  '&amp;': '&',
  '&gt;': '>',
  '&lt;': '<',
  '&nbsp;': ' ',
  '&quot;': '"',
};

// Slack workspace/message/file URLs (e.g. foo.slack.com, files.slack.com) —
// these require an authenticated session, so fetchUrl can't read them. Its
// developer docs, status page and help center are ordinary public pages (#411).
const PUBLIC_SLACK_HOSTS = new Set(['api.slack.com', 'status.slack.com']);

export function isSlackLink(url: string): boolean {
  try {
    const { hostname, pathname } = new URL(url);
    const host = hostname.toLowerCase();
    if (
      PUBLIC_SLACK_HOSTS.has(host) ||
      (host === 'slack.com' && pathname.startsWith('/help'))
    ) {
      return false;
    }
    return host === 'slack.com' || host.endsWith('.slack.com');
  } catch {
    return false;
  }
}

const permalinkSchema = z.looseObject({
  error: z.string().optional(),
  ok: z.boolean(),
  permalink: z.string().optional(),
});

const MAX_PERMALINKS = 50;

function channelIdFromThread(thread: Thread): string | undefined {
  const [platform, channelId] = thread.id.split(':');
  return platform === 'slack' ? channelId : undefined;
}

export function getPermalinkTool({
  askerUserId,
  thread,
}: {
  askerUserId: string;
  thread: Thread;
}) {
  return tool({
    description:
      "Get shareable Slack permalinks for messages, e.g. to cite them: in this channel by default, or in any channel the asker can read. Citing several messages? Pass ALL their ts in ONE call (`messageTs` takes a list), not one call each. If a link fails, don't build it by hand; say you couldn't get one.",
    inputSchema: z.object({
      channelId: z
        .string()
        .optional()
        .describe(
          "The messages' channel id; omit for the current channel. Needed for a message found elsewhere (e.g. by searchSlack)."
        ),
      // #263: a summary citing 10 messages ran 10 serial calls, 2-4s each.
      messageTs: z
        .union([
          z.string().min(1),
          z.array(z.string().min(1)).min(1).max(MAX_PERMALINKS),
        ])
        .describe(
          `Timestamp (ts) of the message, e.g. 1781599802.270109, or a list of up to ${MAX_PERMALINKS} ts in that channel.`
        ),
    }),
    execute: async ({ channelId: requested, messageTs }) => {
      try {
        const currentChannelId = channelIdFromThread(thread);
        const channelId = requested
          ? toRawSlackChannelId(requested)
          : currentChannelId;
        if (!channelId) {
          return {
            error: 'Could not resolve a Slack channel for this thread.',
            success: false,
          };
        }
        // A permalink confirms a message exists; elsewhere that is a read of
        // another conversation, so it carries the same membership gate.
        if (
          !(await mayReadChannel({ askerUserId, channelId, currentChannelId }))
        ) {
          return { error: PRIVATE_CHANNEL_REFUSAL, success: false };
        }
        const wanted = typeof messageTs === 'string' ? [messageTs] : messageTs;
        const links = await Promise.all(
          wanted.map(async (ts) => {
            const result = permalinkSchema.parse(
              await slack.webClient
                .apiCall('chat.getPermalink', {
                  channel: channelId,
                  message_ts: ts,
                })
                .catch((error: unknown) => ({
                  error: errorMessage(error),
                  ok: false,
                }))
            );
            return result.ok && result.permalink
              ? { permalink: result.permalink, ts }
              : { error: result.error ?? 'unknown', ts };
          })
        );
        const [only] = links;
        if (typeof messageTs === 'string' && only) {
          return 'permalink' in only
            ? { permalink: only.permalink, success: true }
            : {
                error: `Could not get permalink: ${only.error}`,
                success: false,
              };
        }
        return {
          permalinks: links,
          success: links.some((link) => 'permalink' in link),
        };
      } catch (error) {
        logger.warn({ error: errorMessage(error) }, '[getPermalink] failed');
        return { error: errorMessage(error), success: false };
      }
    },
  });
}

interface Page {
  content: string;
  contentType: string;
  /** What the page and the server say about its age (see `pageDates`). */
  dates?: PageDates;
  /** Where a redirect ended, when that isn't the address asked for. */
  finalUrl?: string;
  via: 'direct' | 'r.jina.ai';
  warning?: string;
}

interface PageDates {
  etag?: string;
  lastModified?: string;
  modified?: string;
  note?: string;
  published?: string;
}

const metaContent = (html: string, names: string): string | undefined => {
  const tag = new RegExp(
    `<meta\\b[^>]*(?:property|name|itemprop)=["'](?:${names})["'][^>]*>`,
    'iu'
  ).exec(html)?.[0];
  return /content=["'](?<content>[^"']+)["']/iu.exec(tag ?? '')?.[1];
};

/**
 * When the page says it was published or changed, and the server's
 * Last-Modified unless that is only the second a CDN filled its cache: kyto
 * read one of those as "redeployed today" (#333).
 */
export function pageDates({
  headers,
  html,
}: {
  headers: Headers;
  html: string;
}): PageDates | undefined {
  const published =
    metaContent(html, 'article:published_time|datePublished') ??
    /"datePublished"\s*:\s*"(?<date>[^"]+)"/u.exec(html)?.[1];
  const modified =
    metaContent(html, 'article:modified_time|og:updated_time|dateModified') ??
    /"dateModified"\s*:\s*"(?<date>[^"]+)"/u.exec(html)?.[1];
  const header = headers.get('last-modified');
  const servedAt = Date.parse(headers.get('date') ?? '');
  const age = Number(headers.get('age') ?? 0) * 1000;
  const isCacheTime =
    header !== null &&
    Math.abs(servedAt - age - Date.parse(header)) < CACHE_FILL_SLACK_MS;
  const etag = headers.get('etag');
  const dates: PageDates = {
    ...(published ? { published } : {}),
    ...(modified ? { modified } : {}),
    ...(header && !isCacheTime ? { lastModified: header } : {}),
    ...(isCacheTime
      ? {
          note: "The server's Last-Modified is only when its cache was filled, so it says nothing about when the page changed. Compare `etag` between two reads for that.",
        }
      : {}),
    ...(etag ? { etag } : {}),
  };
  return Object.keys(dates).length > 0 ? dates : undefined;
}

/** `www.example.com` and `docs.example.com` are one site. */
const siteOf = (url: string): string =>
  new URL(url).hostname.split('.').slice(-2).join('.');

/**
 * Fetch a URL as readable text (HTML is stripped to its text content). Throws
 * on a Slack link, a non-OK response, or a page that is only a human check.
 */
async function readPage({
  fresh = false,
  url,
}: {
  /** Not a copy the reader service saved earlier. */
  fresh?: boolean;
  url: string;
}): Promise<Page> {
  // Slack message/file links aren't publicly fetchable (they 302 to a login
  // wall), so callers get pointed at the Slack read tools instead of markup.
  if (isSlackLink(url)) {
    throw new Error(
      "That's a Slack link, which isn't publicly fetchable. Use Slack tools instead: readConversationHistory with the whole link as `permalink` for a message/thread, or getFile for a file link."
    );
  }
  // publicFetch, not fetch: this runs on kyto's host, so a URL (or a redirect)
  // pointing at the metadata endpoint or another container would be
  // read and printed back.
  const request = () =>
    publicFetchFollowed(url, {
      headers: { 'User-Agent': 'kyto-slack-bot' },
      signal: AbortSignal.timeout(15_000),
    });
  let { finalUrl, response } = await request();
  // GitHub now and then answers one 404 for a page that is there (#179).
  const retried =
    response.status === 404 &&
    GITHUB_HOSTS.has(new URL(url).hostname.toLowerCase());
  if (retried) {
    await response.body?.cancel();
    await Bun.sleep(GITHUB_RETRY_MS);
    ({ finalUrl, response } = await request());
  }
  const botWall = response.status === 401 || response.status === 403;
  if (!(response.ok || botWall)) {
    await response.body?.cancel();
    throw new Error(
      `Fetch failed: ${response.status}${retried ? ' (tried twice, so it really is gone or private)' : ''}`
    );
  }
  let contentType = response.headers.get('content-type') ?? '';
  let text = '';
  let raw = '';
  // A PDF comes back as binary bytes, not text: decoding it as a string gave
  // the model `%PDF-1.7` plus mojibake and, when a tool result holding that
  // binary reached the restart checkpoint, broke the Postgres write (#143/#144).
  // Pull the real text out instead.
  if (
    response.ok &&
    /application\/pdf|application\/x-pdf/iu.test(contentType)
  ) {
    const buffer = await readCappedBytes(response);
    try {
      const pdf = await getDocumentProxy(new Uint8Array(buffer));
      const extracted = await extractText(pdf, { mergePages: true });
      text = (
        Array.isArray(extracted.text)
          ? extracted.text.join('\n')
          : extracted.text
      ).trim();
      contentType = 'text/plain';
    } catch (error) {
      throw new Error(
        `That URL is a PDF kyto couldn't read as text (${errorMessage(error)}). Download it into the sandbox and run pdftotext instead.`,
        { cause: error }
      );
    }
    if (!text) {
      throw new Error(
        "That PDF has no extractable text (it's probably scanned images). Download it into the sandbox and OCR it if you need the content."
      );
    }
  } else if (response.ok) {
    raw = await readCapped(response);
    // Strip tags for HTML so the reader gets readable text, not markup. Block
    // ends become line breaks (one 124k-char line could not be grepped or
    // read in parts), and site chrome goes: a legal page's nav menu was read
    // as its first clause (#85).
    text = contentType.includes('text/html')
      ? raw
          .replace(
            /<(?<tag>script|style|noscript|svg|nav|header|footer|aside)\b[\s\S]*?<\/\1>/giu,
            ''
          )
          .replace(
            /<br\s*\/?>|<\/(?:p|div|h[1-6]|li|tr|section|article|blockquote|pre)>/giu,
            '\n'
          )
          .replace(/<[^>]+>/gu, ' ')
          .replace(
            /&(?:#39|amp|gt|lt|nbsp|quot);/gu,
            (entity) => HTML_ENTITIES[entity] ?? entity
          )
          .replace(/[ \t\r\f\v]+/gu, ' ')
          .replace(/ ?\n ?/gu, '\n')
          .replace(/\n{3,}/gu, '\n\n')
          .trim()
      : raw;
  } else {
    await response.body?.cancel();
  }
  let via: 'direct' | 'r.jina.ai' = 'direct';
  const shell =
    contentType.includes('text/html') &&
    (text.length < SHELL_MAX_TEXT_CHARS || isHumanCheck(text));
  if (botWall || shell) {
    const reader = await publicFetch(`${READER_PREFIX}${url}`, {
      headers: {
        'User-Agent': 'kyto-slack-bot',
        ...(fresh ? { 'x-no-cache': 'true' } : {}),
      },
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
    let readerText = '';
    if (reader?.ok) {
      readerText = (await readCapped(reader)).trim();
    } else {
      await reader?.body?.cancel();
    }
    if (readerText.length > text.length) {
      text = readerText;
      contentType = 'text/markdown';
      via = 'r.jina.ai';
    } else if (botWall) {
      // 401/403 on a public page is a bot wall (Cloudflare, a "security
      // verification" page), not a permissions problem: retrying with curl or
      // other headers just burns steps.
      throw new Error(
        `Fetch failed: ${response.status}: the site blocks automated fetches, through a reader too; a real browser may get through, or ask the user to paste or attach the page`
      );
    }
  }
  if (isHumanCheck(text)) {
    throw new Error(
      "Blocked: this page sits behind a captcha or human check, through a reader too, so nothing was read. Open it once with the `browser` tool, or use another source and say this one couldn't be read; don't work through its mirrors."
    );
  }
  if (text.length < SOFT_404_MAX_CHARS && SOFT_404.test(text)) {
    throw new Error(
      `Fetch failed: the page does not exist (the site answered ${response.status}, but the page says it isn't there). Don't report its text as the page.`
    );
  }
  const elsewhere = siteOf(finalUrl) !== siteOf(url);
  const dates = pageDates({ headers: response.headers, html: raw });
  return {
    content: text,
    contentType,
    ...(dates ? { dates } : {}),
    ...(elsewhere ? { finalUrl } : {}),
    via,
    // GoDaddy sent kyto to an ad tracker, whose one-pixel image came back as
    // the page (#364). A long page behind a short link is just a redirect.
    ...(elsewhere && text.length < SHELL_MAX_TEXT_CHARS
      ? {
          warning: `NOT the page you asked for: the site sent this request to ${new URL(finalUrl).hostname}, and these ${text.length} characters are what is there. Treat the page as unread unless that is plainly it.`,
        }
      : {}),
  };
}

const isHumanCheck = (text: string): boolean =>
  text.length < SOFT_404_MAX_CHARS && HUMAN_CHECK.test(text);

type PagePart = Page & {
  nextOffset?: number;
  totalChars: number;
  truncated: boolean;
};

function partOf({ offset, page }: { offset: number; page: Page }): PagePart {
  const end = offset + MAX_CONTENT_CHARS;
  const truncated = page.content.length > end;
  return {
    ...page,
    content: page.content.slice(offset, end),
    ...(truncated ? { nextOffset: end } : {}),
    totalChars: page.content.length,
    truncated,
  };
}

/** The first part of a page, for 'script' reminders, which post one on a schedule. */
export async function fetchUrlText({
  url,
}: {
  url: string;
}): Promise<PagePart> {
  return partOf({ offset: 0, page: await readPage({ url }) });
}

/** A whole page as text, for a reminder that watches one. */
export async function fetchPageText({ url }: { url: string }): Promise<string> {
  const { content, via } = await readPage({ fresh: true, url });
  // The reader's own header has dates in it: they would count as a change.
  return via === 'direct'
    ? content
    : content.replace(/^[\s\S]*?\nMarkdown Content:\n/u, '');
}

// Pages a thread has read, so a later turn needn't fetch them again and can
// still quote one the site has since refused (#321). In memory: a restart
// only costs a refetch.
const PAGE_TTL_MS = 60 * 60 * 1000;
const MAX_SAVED_CHARS = 30_000_000;
const savedPages = new Map<
  string,
  { at: number; page: Page; threadId: string; url: string }
>();

const pageKey = ({ threadId, url }: { threadId: string; url: string }) =>
  `${threadId} ${url.replace(/#.*$/u, '').replace(/\/$/u, '')}`;

function savePageForThread(entry: {
  page: Page;
  threadId: string;
  url: string;
}): void {
  const key = pageKey(entry);
  savedPages.delete(key);
  savedPages.set(key, { ...entry, at: Date.now() });
  let total = 0;
  for (const { page } of savedPages.values()) {
    total += page.content.length;
  }
  for (const [old, { at, page }] of savedPages) {
    if (total <= MAX_SAVED_CHARS && Date.now() - at < PAGE_TTL_MS) {
      break;
    }
    total -= page.content.length;
    savedPages.delete(old);
  }
}

const minutesAgo = (at: number): string => {
  const minutes = Math.round((Date.now() - at) / 60_000);
  return minutes < 1 ? 'under a minute' : `${minutes} min`;
};

/**
 * A page for a thread: the copy it read within the hour, or a new fetch. When
 * a fetch fails, the error names the copies of that page the thread does have:
 * the same document was refused under a slightly different address (#321).
 */
export async function pageForThread({
  fresh = false,
  threadId,
  url,
}: {
  fresh?: boolean;
  /** Unset (a `!secret` turn): nothing is kept or looked up. */
  threadId: string | undefined;
  url: string;
}): Promise<{ page: Page; savedCopy?: string }> {
  if (!threadId) {
    return { page: await readPage({ url }) };
  }
  const saved = savedPages.get(pageKey({ threadId, url }));
  if (!fresh && saved && Date.now() - saved.at < PAGE_TTL_MS) {
    return {
      page: saved.page,
      savedCopy: `The copy this thread read ${minutesAgo(saved.at)} ago. Pass fresh: true if it may have changed since.`,
    };
  }
  try {
    const page = await readPage({ url });
    savePageForThread({ page, threadId, url });
    return { page };
  } catch (error) {
    const wanted = new URL(url);
    const name = wanted.pathname.split('/').filter(Boolean).at(-1);
    const copy = [...savedPages.values()].find((entry) => {
      const other = new URL(entry.url);
      return (
        entry.threadId === threadId &&
        Date.now() - entry.at < PAGE_TTL_MS &&
        other.hostname === wanted.hostname &&
        other.pathname.split('/').filter(Boolean).at(-1) === name
      );
    });
    throw copy
      ? new Error(
          `${errorMessage(error)}. But this thread read ${copy.url} ${minutesAgo(copy.at)} ago: fetch exactly that (without fresh) for the saved copy.`
        )
      : error;
  }
}

async function readCappedBytes(response: Response): Promise<ArrayBuffer> {
  if (!response.body) {
    return new ArrayBuffer(0);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
      bytes += value.byteLength;
      if (bytes >= MAX_BODY_BYTES) {
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

async function readCapped(response: Response): Promise<string> {
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (bytes >= MAX_BODY_BYTES) {
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text;
}

/** Write a fetched page's whole text to `pages/<host><path>.txt`. */
async function savePage({
  content,
  context,
  url,
}: {
  content: string;
  context: SandboxContext;
  url: string;
}): Promise<string> {
  const { hostname, pathname } = new URL(url);
  const name = `${hostname}${pathname}`
    .replaceAll(/[^\w.-]+/gu, '_')
    .replace(/_+$/u, '')
    .slice(0, 120);
  const path = nodePath.join(
    context.sessionWorkDir,
    'pages',
    `${name || 'page'}.txt`
  );
  await context.session.writeBinaryFile({
    content: new TextEncoder().encode(content),
    path,
  });
  return path;
}

const MAX_BULK_URLS = 40;
const BULK_CONCURRENCY = 6;
const BULK_URL_TIMEOUT_MS = 20_000;

/**
 * Many pages in one call, each saved whole to a file, only a table back. A
 * 40-site survey had one URL per fetchUrl call, so kyto scripted a headful
 * browser instead: 4 minutes of rendering on the 1 GB sandbox, 15 of 40 pages
 * crashed, and the text was worse than the plain fetch (#305).
 */
export function fetchUrlsTool({
  getSandboxContext,
  threadId,
}: {
  getSandboxContext: () => SandboxContext | undefined;
  /** Whose saved pages to use; unset on a `!secret` turn. */
  threadId: string | undefined;
}) {
  return tool({
    description: `Fetch up to ${MAX_BULK_URLS} web pages in ONE call, ${BULK_CONCURRENCY} at a time, each saved whole to pages/<host><path>.txt in the sandbox (same reader as fetchUrl, bot-walled and JavaScript pages included). You get back only a table: url, path, totalChars, via, or the error. Then grep the pages directory or readFile what you need. For a survey of many sites (every program's rules, every shop page) use this, never a browser loop.`,
    inputSchema: z.object({
      urls: z
        .array(z.string().url())
        .min(1)
        .max(MAX_BULK_URLS)
        .describe('The page URLs, whole.'),
    }),
    execute: async ({ urls }) => {
      const context = getSandboxContext();
      if (!context) {
        return {
          error:
            'No sandbox in this turn, so pages cannot be saved; use fetchUrl one page at a time.',
          success: false,
        };
      }
      const unique = [...new Set(urls)];
      const results: Record<string, unknown>[] = [];
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < unique.length) {
          const url = unique[next] ?? '';
          next += 1;
          try {
            const { page, savedCopy } = await Promise.race([
              pageForThread({ threadId, url }),
              new Promise<never>((_resolve, reject) =>
                setTimeout(
                  () =>
                    reject(
                      new Error(`no answer in ${BULK_URL_TIMEOUT_MS / 1000}s`)
                    ),
                  BULK_URL_TIMEOUT_MS
                ).unref()
              ),
            ]);
            const path = await savePage({
              content: page.content,
              context,
              url,
            });
            results.push({
              path,
              totalChars: page.content.length,
              url,
              via: page.via,
              ...(page.warning ? { warning: page.warning } : {}),
              ...(savedCopy ? { savedCopy: true } : {}),
            });
          } catch (error) {
            results.push({ error: errorMessage(error), url });
          }
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(BULK_CONCURRENCY, unique.length) },
          worker
        )
      );
      const order = new Map(unique.map((url, index) => [url, index]));
      results.sort(
        (a, b) =>
          (order.get(String(a.url)) ?? 0) - (order.get(String(b.url)) ?? 0)
      );
      const failed = results.filter((row) => 'error' in row).length;
      return {
        pages: results,
        success: failed < results.length,
        summary: `Saved ${results.length - failed} of ${results.length} pages${failed ? ` (${failed} failed)` : ''}.`,
      };
    },
  });
}

export function fetchUrlTool({
  getSandboxContext,
  threadId,
}: {
  getSandboxContext: () => SandboxContext | undefined;
  /** Whose saved pages to use; unset on a `!secret` turn. */
  threadId: string | undefined;
}) {
  return tool({
    description:
      "Fetch the text content of a specific URL the user pasted or referenced. Use this instead of a web search when you already have the exact link. A bot-walled or JavaScript-only page is read through a rendering reader automatically (`via` says which route worked). A page this thread read in the last hour comes from its saved copy (`savedCopy` says how old); `dates` holds what the page and server say about its age. A page longer than 20,000 characters comes in parts: the result's `totalChars` is the whole page and `nextOffset` is where the next part starts: call again with `offset: nextOffset` (several offsets in parallel is fine) until there is no `nextOffset`. Read every part before summarising or quoting a whole page; never present a summary of part of a page as the page's. For a long DOCUMENT (a legal page, a story, docs) pass `toFile: true` instead: the whole cleaned text is saved in the sandbox in one call and you get its path, length and opening), then grep it or read it with readFile, in parallel ranges. Don't curl and convert HTML by hand.",
    inputSchema: z.object({
      fresh: z
        .boolean()
        .optional()
        .describe(
          'Fetch it again now, even if this thread has a saved copy: for a page that changes (a status, a price, a deploy you are checking).'
        ),
      toFile: z
        .boolean()
        .optional()
        .describe(
          'Save the whole page as text in the sandbox instead of returning a part of it.'
        ),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "Character offset to start from: a previous result's `nextOffset`. Omit for the start."
        ),
      url: z.string().url().describe('The URL to fetch.'),
    }),
    execute: async ({ fresh, offset, toFile, url }) => {
      try {
        if (!toFile) {
          const { page, savedCopy } = await pageForThread({
            fresh,
            threadId,
            url,
          });
          return {
            ...partOf({ offset: offset ?? 0, page }),
            ...(savedCopy ? { savedCopy } : {}),
            success: true,
          };
        }
        const context = getSandboxContext();
        if (!context) {
          throw new Error(
            'No sandbox in this turn, so the page cannot be saved; fetch it without toFile and read it in parts.'
          );
        }
        const { page, savedCopy } = await pageForThread({
          fresh,
          threadId,
          url,
        });
        const path = await savePage({ content: page.content, context, url });
        return {
          contentType: page.contentType,
          lines: page.content.split('\n').length,
          path,
          preview: page.content.slice(0, SAVED_PREVIEW_CHARS),
          success: true,
          totalChars: page.content.length,
          via: page.via,
          ...(page.dates ? { dates: page.dates } : {}),
          ...(page.warning ? { warning: page.warning } : {}),
          ...(savedCopy ? { savedCopy } : {}),
        };
      } catch (error) {
        logger.warn({ error: errorMessage(error) }, '[fetchUrl] failed');
        return { error: errorMessage(error), success: false };
      }
    },
  });
}
