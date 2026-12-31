import { isPromptConstructionError } from '@/lib/agent/routing';
import { BudgetExhaustedError } from '@/lib/errors/budget-exhausted';
import { SharedCapError } from '@/lib/errors/shared-cap';
import { errorMessage } from '@/lib/utils/error';
import type { AgentErrorStage } from '@/types/agent';

const SPEND_AMOUNT_PATTERN = /\$\d+(?:\.\d+)?/u;

const MINUTES_PER_HOUR = 60;
const MS_PER_MINUTE = 60_000;

// Hack Club's daily spend window is the UTC day (hackclub/ai
// `startOfUtcDay`, and `timezone DEFAULT 'UTC'` on its billing policies). This
// used to count to London midnight, an hour late all summer.
export function timeUntilUtcMidnight(now: Date = new Date()): {
  hours: number;
  minutes: number;
} {
  const next = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1
  );
  const left = Math.ceil((next - now.getTime()) / MS_PER_MINUTE);
  return {
    hours: Math.floor(left / MINUTES_PER_HOUR),
    minutes: left % MINUTES_PER_HOUR,
  };
}

const CREDIT_ERROR_PATTERN =
  /\b(?:credit|credits|quota|daily limit|requires more credits)\b/iu;
const CONTEXT_ERROR_PATTERN =
  /\b(?:max_tokens|maximum context|context length|too many tokens)\b/iu;
const PROVIDER_TIMEOUT_PATTERN =
  /\b(?:5\d\d|gateway time-out|gateway timeout|cloudflare|timeout occurred|origin_response_timeout)\b/iu;

const NETWORK_ERROR_PATTERN =
  /fetch failed|network|socket|econn|etimedout|terminated|connection/iu;

// Why every model failed, read off the last one's error: out of credits and
// rate-limited say "wait", anything else just "none answered".
const RATE_LIMIT_PATTERN =
  /\b(?:429|rate.?limit|too many requests|resource.?exhausted|overloaded)\b/iu;

/**
 * A throw from kyto's own code rather than from a model or provider: the
 * runtime's own error types, which no provider SDK uses for a failed call.
 */
export function isKytoBug(error: unknown): error is Error {
  return (
    (error instanceof TypeError ||
      error instanceof ReferenceError ||
      error instanceof RangeError ||
      error instanceof SyntaxError) &&
    // fetch reports a dropped connection as a TypeError ("fetch failed").
    !NETWORK_ERROR_PATTERN.test(error.message)
  );
}

export function agentErrorMessage({
  error,
  stage = 'before_output',
}: {
  error: unknown;
  stage?: AgentErrorStage;
}): string {
  const message = errorMessage(error);
  // Budget exhaustion is the real cause regardless of how far the turn got, so
  // it wins over the stage-based messages. Name the daily cap when the 429 text
  // carried it. Deliberately does NOT explain the proxy's pessimistic limit
  // accounting — just that the daily budget is spent.
  if (error instanceof SharedCapError) {
    return error.message;
  }
  if (error instanceof BudgetExhaustedError) {
    const amount = message.match(SPEND_AMOUNT_PATTERN)?.[0] ?? '$3';
    const { hours, minutes } = timeUntilUtcMidnight();
    return `_my daily model budget (${amount}/day) is used up, so every model is out of credits for today. it resets at utc midnight, in ${hours}h ${minutes}m_`;
  }
  // Kyto assembled a prompt the SDK refuses to send. No model ever saw it, so
  // "the provider failed" would be a lie and "try again" is useless advice —
  // the same thread state rebuilds the same broken prompt. Say what it is.
  if (isPromptConstructionError(error)) {
    return "_i built a broken prompt for this one and couldn't send it. that's a bug in me, not a model outage, and a new thread works around it_";
  }
  // A crash in kyto's own code used to read "every model i tried failed",
  // which sent people waiting on an outage that wasn't one.
  if (isKytoBug(error)) {
    return `_something broke on my side (${error.name}), so this turn stopped. the owner's been told. try again, and if it keeps happening, say so_`;
  }
  if (stage === 'after_text') {
    return "_i hit an error while sending this, so the reply above may be cut short. send a follow-up and i'll pick up from here_";
  }
  if (stage === 'after_progress') {
    return "_i hit an error partway through. the steps above show what got done, send a follow-up and i'll pick up from there_";
  }
  if (CREDIT_ERROR_PATTERN.test(message)) {
    return "_i'm out of model credits for this one. try again later, or ask for something smaller_";
  }
  if (CONTEXT_ERROR_PATTERN.test(message)) {
    return "_that's too big for the model budget i have right now. try a shorter ask or a new thread_";
  }
  if (PROVIDER_TIMEOUT_PATTERN.test(message)) {
    return "_every model i tried timed out. try again in a bit, or send a shorter follow-up and i'll continue from here_";
  }
  if (RATE_LIMIT_PATTERN.test(message)) {
    return '_every model i can use is rate-limited right now. try again in a few minutes_';
  }
  return "_i couldn't answer this, none of the models i tried came back with anything. send it again in a bit_";
}
