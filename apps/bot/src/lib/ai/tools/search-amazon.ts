import { tool } from 'ai';
import { z } from 'zod';
import logger from '@/lib/logger';
import { errorMessage } from '@/lib/utils/error';

// Amazon prices for a list of parts. By hand each query was a curl loop with
// retries, 134-213s a turn for searches Amazon was refusing anyway (#225). Here
// the store is opened once in the stealth browser and every search runs inside
// that page at the same time, with its cookies.

const STORES = [
  'amazon.com',
  'amazon.in',
  'amazon.co.uk',
  'amazon.ca',
  'amazon.de',
  'amazon.com.au',
] as const;
const MAX_QUERIES = 12;
const MAX_ROWS = 10;
const QUERY_TIMEOUT_MS = 25_000;
const CACHE_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 500;

const rowSchema = z.object({
  asin: z.string(),
  price: z.string().nullable(),
  sponsored: z.boolean(),
  title: z.string(),
});
const pageSchema = z.object({
  results: z.array(
    z.object({ rows: z.array(rowSchema), status: z.number(), text: z.string() })
  ),
  state: z.enum(['ready', 'continue']),
});
type Row = z.infer<typeof rowSchema>;

// Prices are the same for everyone, so one person's search serves the next.
const cache = new Map<string, { at: number; rows: Row[] }>();

/** Runs in the store's own page; `eval` prints what it resolves to as JSON. */
function pageScript(queries: string[]): string {
  return `(async () => {
  const queries = ${JSON.stringify(queries)};
  const button = [...document.querySelectorAll('button, input[type=submit]')].find((e) => /continue shopping/i.test(e.textContent || e.value || ''));
  if (button && !document.querySelector('#nav-logo, #twotabsearchtextbox')) {
    setTimeout(() => button.click(), 50);
    return JSON.stringify({ state: 'continue', results: [] });
  }
  const one = async (query) => {
    try {
      const response = await fetch('/s?k=' + encodeURIComponent(query), { signal: AbortSignal.timeout(${QUERY_TIMEOUT_MS}) });
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      const rows = [...page.querySelectorAll('[data-component-type="s-search-result"]')].slice(0, 30).map((item) => ({
        asin: item.dataset.asin || '',
        price: item.querySelector('.a-price .a-offscreen')?.textContent?.trim() ?? null,
        sponsored: Boolean(item.querySelector('.puis-sponsored-label-text, [aria-label*="ponsored"]')),
        title: [...item.querySelectorAll('h2')].map((e) => e.textContent.trim()).join(' ').slice(0, 160),
      })).filter((row) => row.asin && row.title);
      return { rows, status: response.status, text: page.title.slice(0, 80) };
    } catch (error) {
      return { rows: [], status: 0, text: String(error).slice(0, 80) };
    }
  };
  return JSON.stringify({ state: 'ready', results: await Promise.all(queries.map(one)) });
})()`;
}

/** The JSON a page script returned: agent-browser prints it as a JSON string. */
function parsePage(stdout: string) {
  const line = stdout
    .split('\n')
    .findLast((entry) => entry.trim().startsWith('"{'));
  return pageSchema.parse(JSON.parse(z.string().parse(JSON.parse(line ?? ''))));
}

export function searchAmazonTool({
  runBrowser,
}: {
  /** The `browser` tool's own runner, so the two never fight over the page. */
  runBrowser: (command: string) => Promise<{
    error?: string;
    stderr?: string;
    stdout?: string;
    success: boolean;
  }>;
}) {
  return tool({
    description: `Search Amazon for up to ${MAX_QUERIES} things at once and get title, price and link for each, in seconds. Use it for any price or parts-list question instead of fetching Amazon pages yourself. It answers \`blocked\` straight away when the store refuses: don't retry it another way, say live prices aren't readable there right now, and use other shops (fetchUrl, searchWeb).`,
    inputSchema: z.object({
      queries: z
        .array(z.string().min(2).max(120))
        .min(1)
        .max(MAX_QUERIES)
        .describe('One search per item, e.g. "ryzen 5 7600".'),
      results: z.number().int().min(1).max(MAX_ROWS).default(5),
      store: z
        .enum(STORES)
        .describe("The store of the person's country, e.g. amazon.in."),
    }),
    execute: async ({ queries, results, store }) => {
      const key = (query: string) => `${store} ${query.trim().toLowerCase()}`;
      const fresh = (query: string) => {
        const hit = cache.get(key(query));
        return hit && Date.now() - hit.at < CACHE_MS ? hit : undefined;
      };
      const missing = [...new Set(queries.filter((query) => !fresh(query)))];
      const failed = new Map<string, string>();
      try {
        if (missing.length > 0) {
          const script = Buffer.from(pageScript(missing)).toString('base64');
          const ask = async (before: string) => {
            const ran = await runBrowser(
              `batch --bail "${before}" "wait 1500" "eval -b ${script}"`
            );
            if (!ran.success) {
              throw new Error(
                ran.error ??
                  `the store did not open: ${ran.stderr?.slice(0, 300)}`
              );
            }
            return parsePage(ran.stdout ?? '');
          };
          let page = await ask(`open https://www.${store}/`);
          if (page.state === 'continue') {
            page = await ask('wait 1500');
          }
          for (const [index, query] of missing.entries()) {
            const result = page.results[index];
            if (result && result.rows.length > 0) {
              cache.set(key(query), { at: Date.now(), rows: result.rows });
            } else {
              failed.set(
                query,
                result ? `${result.status} ${result.text}` : 'no answer'
              );
            }
          }
          for (const old of [...cache.keys()].slice(0, -CACHE_MAX)) {
            cache.delete(old);
          }
        }
      } catch (error) {
        return { blocked: true, error: errorMessage(error), success: false };
      }
      if (missing.length > 0 && failed.size === missing.length) {
        logger.info(
          { reason: [...failed.values()][0], store },
          '[amazon] every search was refused'
        );
      }
      const answered = queries.filter((query) => !failed.has(query));
      return {
        ...(failed.size > 0
          ? {
              blocked: answered.length === 0,
              refused: Object.fromEntries(failed),
            }
          : {}),
        items: answered.map((query) => {
          const hit = cache.get(key(query));
          return {
            query,
            readAt: hit ? new Date(hit.at).toISOString() : undefined,
            results: (hit?.rows ?? []).slice(0, results).map((row) => ({
              ...row,
              url: `https://www.${store}/dp/${row.asin}`,
            })),
          };
        }),
        note: "Prices are what the search page showed to a visitor from the sandbox's country; open the item for stock and delivery.",
        success: answered.length > 0,
      };
    },
  });
}
