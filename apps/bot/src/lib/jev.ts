import { HACKCLUB_PROVIDER } from '@repo/ai';
import { env } from '@/env';
import {
  cachedDeadness,
  markRungDead,
  markTierDead,
} from '@/lib/agent/fallback-cache';
import { recordJevSpend } from '@/lib/spend';
import { errorMessage } from '@/lib/utils/error';

const JEV_URL = 'https://ai.hackclub.com/proxy/v1/jev/systemone';

// Statuses that will fail the same way next time: not asked for 30 minutes.
const HARD_STATUSES = new Set([401, 402, 403]);
// Hack Club's own words for kyto's spent cap, which stops its models too. Any
// other refusal is only Jev's: on 2026-12-24 its supplier ran out of credits
// (also a 402) while Hack Club's models answered, and calling that "Hack Club
// is out" put every turn on Gemini.
const HACKCLUB_SPENT = /spending limit|daily limit/iu;
const JEV_KEY = 'jev';

/**
 * One call to Jev on Hack Club, for the anti-coding gate, the tool preload and
 * the addressed check. While Hack Club is remembered dead (fallback-cache) no
 * request is made at all: with the daily cap spent, all three paid a 402 on
 * every turn, up to 5.7s of setup, for an answer kyto already knew (#357). A
 * spent cap found here marks the tier dead for the router as well.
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
  const { providers, rungs } = cachedDeadness();
  if (providers.includes(HACKCLUB_PROVIDER)) {
    return { refused: 'Hack Club is out (remembered); not asked' };
  }
  if (rungs.includes(JEV_KEY)) {
    return { refused: 'Jev is out (remembered); not asked' };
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
      const reason = `jev ${response.status}: ${text}`.slice(0, 200);
      if (HACKCLUB_SPENT.test(text)) {
        markTierDead({ provider: HACKCLUB_PROVIDER, reason });
      } else if (HARD_STATUSES.has(response.status)) {
        markRungDead({ key: JEV_KEY, reason });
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
