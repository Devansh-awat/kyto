import { MERCURY_MODEL, PRIMARY_MODEL } from '@repo/ai';
import type { SpendGate, SpendRecord } from '@repo/ai/spend';
import { setSpendGate, setSpendSink } from '@repo/ai/spend';
import type { SpendGroup } from '@repo/db/queries';
import {
  callStats,
  recordModelSpend,
  summarizeModelSpend,
  sumProviderSpendSince,
  sumUserSharedSpendSince,
} from '@repo/db/queries';
import { z } from 'zod';
import { timeUntilUtcMidnight } from '@/lib/errors';
import { GatewayCapError } from '@/lib/errors/gateway-cap';
import { SharedCapError } from '@/lib/errors/shared-cap';
import logger, { threadLogContext } from '@/lib/logger';
import { errorMessage } from '@/lib/utils/error';

// Hack Club's price for Jev (hackclub/ai src/gateway/routes/jev.ts): input
// tokens only, output free.
const JEV_INPUT_USD_PER_TOKEN = 0.042 / 1_000_000;
// Hack Club takes 30% off a Claude request only when Anthropic served it
// (hackclub/ai `src/billing/discounts.ts`); every anthropic/* request kyto sends
// was pinned there until 2026-11-26 (the old rows stay), and `costUsd` is list price.
const HACKCLUB_CLAUDE_DISCOUNT = 0.3;
// Hack Club's default daily allowance, counted over the UTC day.
const HACKCLUB_DAILY_USD = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SPEND_DAYS = 90;

/**
 * What the owner's Vercel gateway key may spend in a UTC day, everyone's calls
 * together (owner's call 2026-12-15). Past it the gateway refuses: a normal
 * turn falls on to Gemini, and code work says it is unavailable until midnight
 * UTC. Vercel's own monthly Token Pass is the hard ceiling behind it.
 */
const GATEWAY_DAILY_CAP_USD = 20;

/** The providers whose spend counts toward a person's daily shared cap. */
const SHARED_PROVIDERS = new Set(['hackclub', 'vercel']);

// Paid money spent but not in `model_spend` yet: the finished steps of calls
// still running, and rows being written.
interface Unbooked {
  day: number;
  provider: string;
  usd: number;
  userId: string | undefined;
}
const unbooked = new Set<Unbooked>();

function utcDayStart(): number {
  return new Date().setUTCHours(0, 0, 0, 0);
}

/** What one person has spent of the shared Hack Club budget this UTC day. */
export async function sharedSpendToday(userId: string): Promise<number> {
  const day = utcDayStart();
  // Fails OPEN: a DB hiccup must not lock anyone out.
  const booked = await sumUserSharedSpendSince(userId, new Date(day)).catch(
    (error: unknown) => {
      logger.warn(
        { err: errorMessage(error), userId },
        '[spend] could not read the daily shared-key spend; counting none'
      );
      return 0;
    }
  );
  let total = booked;
  for (const entry of unbooked) {
    if (
      entry.userId === userId &&
      entry.day === day &&
      SHARED_PROVIDERS.has(entry.provider)
    ) {
      total += entry.usd;
    }
  }
  return total;
}

/** What the owner's Vercel gateway key has spent this UTC day, everyone's. */
async function gatewaySpendToday(): Promise<number> {
  const day = utcDayStart();
  // Fails OPEN like the per-user read: Vercel's own pass still bounds it.
  const booked = await sumProviderSpendSince({
    provider: 'vercel',
    since: new Date(day),
  }).catch((error: unknown) => {
    logger.warn(
      { err: errorMessage(error) },
      '[spend] could not read the gateway spend; counting none'
    );
    return 0;
  });
  let total = booked;
  for (const entry of unbooked) {
    if (entry.provider === 'vercel' && entry.day === day) {
      total += entry.usd;
    }
  }
  return total;
}

/** Whether the gateway key may take another request today. */
export async function gatewayUnderCap(): Promise<boolean> {
  return (await gatewaySpendToday()) < GATEWAY_DAILY_CAP_USD;
}

async function assertGatewayCap(): Promise<void> {
  if (await gatewayUnderCap()) {
    return;
  }
  throw new GatewayCapError(GATEWAY_DAILY_CAP_USD);
}

type SpendContext = ReturnType<typeof threadLogContext.getStore>;

/** Throws once the person this work is for has spent their daily share. */
export async function assertSharedCap(
  context: SpendContext = threadLogContext.getStore()
): Promise<void> {
  if (!(context?.userId && context.sharedCap)) {
    return;
  }
  const spent = await sharedSpendToday(context.userId);
  if (spent < DAILY_SHARED_CAP_USD) {
    return;
  }
  if (context.sharedCap !== 'reached') {
    logger.info(
      { spent, threadId: context.threadId, userId: context.userId },
      '[spend] user hit the daily shared-key cap mid-turn'
    );
  }
  context.sharedCap = 'reached';
  throw new SharedCapError(DAILY_SHARED_CAP_USD);
}

// Steps are counted for everyone a call is attributed to, not only the capped:
// a turn of theirs that starts meanwhile has to see them. A gateway call is
// gated even outside a turn (reminders, background work): its cap is global.
function openGate(provider: string): SpendGate | undefined {
  const context = threadLogContext.getStore();
  const gateway = provider === 'vercel';
  if (!(context?.userId || gateway)) {
    return;
  }
  const entry: Unbooked = {
    day: 0,
    provider,
    usd: 0,
    userId: context?.userId,
  };
  return {
    beforeRequest: async () => {
      await assertSharedCap(context);
      if (gateway) {
        await assertGatewayCap();
      }
    },
    onStep: (costUsd) => {
      entry.day = utcDayStart();
      entry.usd += costUsd;
      unbooked.add(entry);
    },
    settle: () => {
      unbooked.delete(entry);
    },
  };
}

function save(record: SpendRecord): void {
  const context = threadLogContext.getStore();
  const entry: Unbooked | undefined = SHARED_PROVIDERS.has(record.provider)
    ? {
        day: utcDayStart(),
        provider: record.provider,
        usd: record.costUsd ?? 0,
        userId: context?.userId,
      }
    : undefined;
  if (entry) {
    unbooked.add(entry);
  }
  recordModelSpend({
    ...record,
    // Every turn (and what it starts, subagents included) runs inside the
    // thread's log context; background work outside one is filed thread-less.
    threadId: context?.threadId ?? null,
    // Attributed to the turn's user so the per-user daily cap can sum it.
    userId: context?.userId ?? null,
  })
    .catch((error: unknown) => {
      logger.warn(
        { err: errorMessage(error), source: record.source },
        '[spend] could not record a model call'
      );
    })
    .finally(() => {
      if (entry) {
        unbooked.delete(entry);
      }
    });
}

/** Every model call from here on lands in `model_spend`, held to the cap. */
export function startSpendLedger(): void {
  setSpendSink(save);
  setSpendGate(openGate);
}

const jevUsageSchema = z.object({
  usage: z.object({ input_tokens: z.number() }),
});

/** A Jev response's bill. `source` names the question it answered. */
export function recordJevSpend({
  body,
  source,
}: {
  body: unknown;
  source: string;
}): void {
  const parsed = jevUsageSchema.safeParse(body);
  if (!parsed.success) {
    return;
  }
  const inputTokens = parsed.data.usage.input_tokens;
  save({
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: inputTokens * JEV_INPUT_USD_PER_TOKEN,
    effort: null,
    inputTokens,
    model: 'jev',
    outputTokens: 0,
    provider: 'hackclub',
    reasoningTokens: 0,
    source,
  });
}

const openRouterUsageSchema = z.object({
  usage: z.object({
    completion_tokens: z.number().optional(),
    cost: z.number().optional(),
    cost_details: z
      .object({ upstream_inference_cost: z.number().nullish() })
      .optional(),
    prompt_tokens: z.number().optional(),
  }),
});

/**
 * The bill of a raw chat-completions call made outside `streamAttempt` (image
 * generation). Same reading as stepsCostUsd: on a BYOK route `cost` is 0 and
 * the real figure is the upstream one.
 */
export function recordCompletionSpend({
  body,
  model,
  source,
}: {
  body: unknown;
  model: string;
  source: string;
}): void {
  const usage = openRouterUsageSchema.safeParse(body).data?.usage;
  if (!usage) {
    return;
  }
  const upstream = usage.cost_details?.upstream_inference_cost;
  save({
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: usage.cost || upstream || (usage.cost ?? null),
    effort: null,
    inputTokens: usage.prompt_tokens ?? 0,
    model,
    outputTokens: usage.completion_tokens ?? 0,
    provider: 'hackclub',
    reasoningTokens: 0,
    source,
  });
}

function usd(value: number): string {
  return `$${value.toFixed(value < 0.1 ? 4 : 2)}`;
}

/**
 * Who paid: kyto's own Hack Club key (the one with the daily limit), someone's
 * own key (`byok:*` — their money, not kyto's budget), or another of kyto's
 * providers (Gemini for compaction). Summing all three as one figure made
 * `!spend` read ~4x Hack Club's dashboard on a day one person coded on their key.
 */
function payerOf(provider: string): 'kyto' | 'own' | 'other' {
  if (provider === 'hackclub') {
    return 'kyto';
  }
  return provider.startsWith('byok:') ? 'own' : 'other';
}

/** What Hack Club's dashboard counts: list price, less its Claude discount. */
function hackclubBilled(group: SpendGroup): number {
  return group.model.startsWith('anthropic/')
    ? group.costUsd * (1 - HACKCLUB_CLAUDE_DISCOUNT)
    : group.costUsd;
}

function describeGroups(groups: SpendGroup[]): string[] {
  const bySource = new Map<string, { calls: number; cost: number }>();
  for (const group of groups) {
    const entry = bySource.get(group.source) ?? { calls: 0, cost: 0 };
    entry.calls += group.calls;
    entry.cost += group.costUsd;
    bySource.set(group.source, entry);
  }
  const sources = [...bySource.entries()]
    .sort((a, b) => b[1].cost - a[1].cost)
    .map(
      ([source, entry]) =>
        `• ${source}: ${usd(entry.cost)} (${entry.calls} calls)`
    );
  const models = [...groups]
    .sort((a, b) => b.costUsd - a.costUsd)
    .map((group) => {
      const hit =
        group.inputTokens > 0
          ? Math.round((100 * group.cacheReadTokens) / group.inputTokens)
          : 0;
      const unpriced = group.unpriced > 0 ? `, ${group.unpriced} unpriced` : '';
      const provider =
        payerOf(group.provider) === 'kyto' ? '' : ` · ${group.provider}`;
      return `• ${group.source} · ${group.model}${group.effort ? ` · ${group.effort}` : ''}${provider}: ${usd(group.costUsd)} — ${group.calls} calls, ${Math.round(group.inputTokens / 1000)}k in (${hit}% cached, ${Math.round(group.cacheWriteTokens / 1000)}k written), ${Math.round(group.outputTokens / 1000)}k out${unpriced}`;
    });
  return [
    '*by source*',
    ...sources,
    '*by source, model and effort*',
    ...models,
  ];
}

/**
 * `!spend [days]` (owner only): the bill since UTC midnight `days - 1` days
 * ago — Hack Club's own day — split by whose key paid, then by what spent it
 * and by model/effort. Given a `threadId` (the command was a reply in a
 * thread), that thread's whole bill instead — everything run in it, subagents,
 * Kevinton's review and compaction included.
 */
export async function describeSpend({
  args,
  threadId,
}: {
  args: string;
  threadId?: string;
}): Promise<string> {
  const requested = Number.parseInt(args.trim(), 10);
  const days =
    Number.isFinite(requested) && requested > 0
      ? Math.min(requested, MAX_SPEND_DAYS)
      : 1;
  const midnight = new Date();
  midnight.setUTCHours(0, 0, 0, 0);
  const since = threadId
    ? undefined
    : new Date(midnight.getTime() - (days - 1) * DAY_MS);
  const groups = await summarizeModelSpend({ since, threadId });
  const scope = since
    ? `since ${since.toISOString().slice(0, 10)} UTC`
    : 'in this thread';
  if (groups.length === 0) {
    return `nothing recorded ${scope} (the ledger started 2026-10-11).`;
  }
  const kyto = groups.filter((group) => payerOf(group.provider) === 'kyto');
  const own = groups.filter((group) => payerOf(group.provider) === 'own');
  const other = groups.filter((group) => payerOf(group.provider) === 'other');
  const sum = (list: SpendGroup[], price: (group: SpendGroup) => number) =>
    list.reduce((total, group) => total + price(group), 0);
  const listPrice = sum(kyto, (group) => group.costUsd);
  const billed = sum(kyto, hackclubBilled);
  const { hours, minutes } = timeUntilUtcMidnight();
  const limit =
    since && days === 1
      ? ` of Hack Club's $${HACKCLUB_DAILY_USD}/day (resets at UTC midnight, in ${hours}h ${minutes}m)`
      : '';
  const lines = [
    `*≈${usd(billed)}* on kyto's Hack Club key ${scope}${limit} — ${usd(listPrice)} at list price, less Hack Club's ${HACKCLUB_CLAUDE_DISCOUNT * 100}% off Claude.`,
    ...describeGroups(kyto),
  ];
  if (own.length > 0) {
    lines.push(
      '',
      `*${usd(sum(own, (group) => group.costUsd))}* on people's own keys — their money, not kyto's budget.`,
      ...describeGroups(own)
    );
  }
  if (other.length > 0) {
    lines.push(
      '',
      `*${usd(sum(other, (group) => group.costUsd))}* on kyto's other providers.`,
      ...describeGroups(other)
    );
  }
  return lines.join('\n');
}

/**
 * What one person may spend of kyto's shared Hack Club budget in a UTC day,
 * at list price (owner's call 2026-10-27). Their own key lifts it.
 */
export const DAILY_SHARED_CAP_USD = 1;

/**
 * `!spend` from anyone but the owner (#190): THEIR OWN usage only, never the
 * bill or anyone else's rows. "How many tokens have I used" used to send the
 * model digging through kyto's source for 2 minutes.
 */
export async function describeOwnSpend({
  args,
  userId,
}: {
  args: string;
  userId: string;
}): Promise<string> {
  const requested = Number.parseInt(args.trim(), 10);
  const days =
    Number.isFinite(requested) && requested > 0
      ? Math.min(requested, MAX_SPEND_DAYS)
      : 1;
  const midnight = new Date();
  midnight.setUTCHours(0, 0, 0, 0);
  const since = new Date(midnight.getTime() - (days - 1) * DAY_MS);
  const groups = await summarizeModelSpend({ since, userId });
  const scope = `since ${since.toISOString().slice(0, 10)} UTC`;
  if (groups.length === 0) {
    return `nothing of yours recorded ${scope} (the ledger started 2026-10-11).`;
  }
  const shared = groups.filter((group) => payerOf(group.provider) === 'kyto');
  const own = groups.filter((group) => payerOf(group.provider) === 'own');
  const sum = (list: SpendGroup[]) =>
    list.reduce((total, group) => total + group.costUsd, 0);
  const tokens = (list: SpendGroup[]) =>
    list
      .reduce(
        (total, group) => total + group.inputTokens + group.outputTokens,
        0
      )
      .toLocaleString('en-US');
  const { hours, minutes } = timeUntilUtcMidnight();
  const cap =
    days === 1
      ? ` of your $${DAILY_SHARED_CAP_USD.toFixed(2)} a day on kyto's shared budget (resets at UTC midnight, in ${hours}h ${minutes}m; your own key in App Home → Models lifts it)`
      : " on kyto's shared budget";
  const lines = [
    `*${usd(sum(shared))}*${cap}, ${scope}: ${tokens(shared)} tokens.`,
    ...describeGroups(shared),
  ];
  if (own.length > 0) {
    lines.push(
      '',
      `*${usd(sum(own))}* on your own key (${tokens(own)} tokens).`,
      ...describeGroups(own)
    );
  }
  lines.push(
    '',
    '_this is what kyto spent for you. your own hack club ai account has its usage at https://ai.hackclub.com_'
  );
  return lines.join('\n');
}

const DEFAULT_EFFORT_DAYS = 7;
// The old haiku and luna rows stay in the table for the history.
const EFFORT_MODELS = [
  PRIMARY_MODEL,
  'anthropic/claude-haiku-5.5',
  'openai/gpt-6-luna',
  MERCURY_MODEL,
];
const EFFORTS = ['low', 'medium', 'high'];
const MS_PER_SECOND = 1000;
const PERCENT = 100;

/**
 * `!effort [days] [source]` (owner only, 2026-10-17): haiku, luna and mercury
 * (2026-10-20) at each effort, over every model call (turns, subagents,
 * Kevinton, reminders, the digest, …; `source` keeps one), as one table, three
 * rows per model. Haiku's cost is what Hack Club bills (30% off, it is pinned to Anthropic), luna's is list price.
 * No answer length: that follows the question, not the model (owner's call
 * 2026-10-17). The waits are split by request because a call's first request
 * processes the whole prompt and its later ones only the new tool result.
 */
export async function describeEffortStats(
  args: string
): Promise<{ markdown: string; text: string }> {
  const days = Math.min(
    Math.max(Number(args.match(/\d+/u)?.[0]) || DEFAULT_EFFORT_DAYS, 1),
    MAX_SPEND_DAYS
  );
  const source = args.match(/[a-z][a-z-]*/u)?.[0];
  const cells = await callStats({
    efforts: EFFORTS,
    models: EFFORT_MODELS,
    since: new Date(Date.now() - days * DAY_MS),
    ...(source ? { source } : {}),
  });
  const scope = `last ${days} day${days === 1 ? '' : 's'}${source ? `, ${source} only` : ', every source'}`;
  if (cells.length === 0) {
    const text = `No measured calls in the ${scope} (calls are measured from 2026-10-17).`;
    return { markdown: text, text };
  }
  const f = (value: number | null, digits = 0) =>
    value === null ? '?' : value.toFixed(digits);
  const s = (ms: number | null) =>
    ms === null ? '?' : `${(ms / MS_PER_SECOND).toFixed(1)}s`;
  const rows = EFFORT_MODELS.flatMap((model) =>
    EFFORTS.map((effort) => {
      const name = `${model.split('/').at(-1)} · ${effort}`;
      const cell = cells.find(
        (entry) => entry.model === model && entry.effort === effort
      );
      if (!cell) {
        return `| ${name} | 0 | – | – | – | – | – | – | – | – |`;
      }
      const discount =
        model === 'anthropic/claude-haiku-5.5'
          ? 1 - HACKCLUB_CLAUDE_DISCOUNT
          : 1;
      const failed = cell.erroredCalls + cell.abortedCalls;
      return `| ${name} | ${cell.calls}${failed > 0 ? ` (${failed} failed)` : ''} | $${f(cell.costPerCall === null ? null : cell.costPerCall * discount, 4)} | ${f(cell.cacheReadShare === null ? null : cell.cacheReadShare * PERCENT)}% | ${s(cell.medianCallMs)} (p90 ${s(cell.p90CallMs)}) | ${f(cell.stepsPerCall, 1)} | ${f(cell.perThinkingStep.reasoningTokens)} | ${s(cell.firstRequest.ttftMs)} / ${s(cell.laterRequests.ttftMs)} | ${s(cell.firstRequest.thinkMs)} / ${s(cell.laterRequests.thinkMs)} | ${f(cell.answerTokensPerSecond)} |`;
    })
  );
  const title = `*Models by effort, ${scope}* (Hack Club prices, haiku's 30% off applied)`;
  return {
    markdown: [
      title,
      '',
      '| model · effort | calls | $/call | cached | call median | steps/call | thinking tok/thinking step | first token, 1st / later request | answer starts, 1st / later request | answer tok/s |',
      '|---|---|---|---|---|---|---|---|---|---|',
      ...rows,
    ].join('\n'),
    text: title,
  };
}
