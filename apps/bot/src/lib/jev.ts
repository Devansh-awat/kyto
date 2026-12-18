import { HACKCLUB_PROVIDER } from '@repo/ai';
import { env } from '@/env';
import { cachedDeadness, markTierDead } from '@/lib/agent/fallback-cache';
import { recordJevSpend } from '@/lib/spend';
import { errorMessage } from '@/lib/utils/error';

const JEV_URL = 'https://ai.hackclub.com/proxy/v1/jev/systemone';

// Statuses that mean Hack Club itself is out (spent cap, key refused), not
// this one request: the turn router stops trying it for 30 minutes too.
const TIER_DEAD_STATUSES = new Set([401, 402, 403]);

/**
 * One call to Jev on Hack Club, for the anti-coding gate, the tool preload and
 * the addressed check. While Hack Club is remembered dead (fallback-cache) no
 * request is made at all: with the daily cap spent, all three paid a 402 on
 * every turn, up to 5.7s of setup, for an answer kyto already knew (#357). A
 * refusal here marks the tier dead for the router as well.
 */
export async function askJev({
  questions,
  source,
  state,
  timeoutMs,
}: {
  questions: Record<string, unknown>;
  /** The `model_spend` source, e.g. `jev-preload`. */
  source: string;
  state: string;
  timeoutMs: number;
}): Promise<{ body: unknown } | { refused: string }> {
  if (cachedDeadness().providers.includes(HACKCLUB_PROVIDER)) {
    return { refused: 'Hack Club is out (remembered); not asked' };
  }
  try {
    const response = await fetch(JEV_URL, {
      body: JSON.stringify({ questions, state }),
      headers: {
        Authorization: `Bearer ${env.HACKCLUB_API_KEY}`,
        'Content-Type': 'application/json',
      },
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const text = (await response.text().catch(() => '')).slice(0, 300);
      if (TIER_DEAD_STATUSES.has(response.status)) {
        markTierDead({
          provider: HACKCLUB_PROVIDER,
          reason: `jev ${response.status}: ${text}`.slice(0, 200),
        });
      }
      return { refused: `${response.status} ${text}` };
    }
    const body: unknown = await response.json();
    recordJevSpend({ body, source });
    return { body };
  } catch (error) {
    return { refused: errorMessage(error) };
  }
}
