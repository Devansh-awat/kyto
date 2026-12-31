// Remembering, ACROSS turns, which of kyto's shared rungs are dead right now
// (owner's ask, 2026-09-29, after coolton's fallback cache — minus its
// background probe, which the owner did not want).
//
// Before this, every turn re-discovered the same outage: a spent Hack Club cap
// cost each new message a doomed request to the primary and a "Thinking ·
// fallback" card before the walk moved on. Now a HARD failure is remembered for
// a while and the next turn starts past it.
//
// Only hard failures count — ones that will fail identically on the next turn:
// the key was refused (401/403), the model is gone (404), the account is out of
// money (402, Hack Club's daily spend limit). A 429, a 5xx, a timeout, an empty
// reply or a looping model says nothing about the NEXT request and is never
// cached; that is what the in-turn walk is for.
//
// Deliberately NOT ported: coolton moves the last WORKING provider to the front.
// kyto's primary is a choice, not a guess, and one fallback that happened to
// answer must not displace it. With no probe, expiry is how a rung comes back.

const DEAD_FOR_MS = 30 * 60 * 1000;

// Statuses that mean "this will fail the same way next turn too".
const HARD_STATUSES = new Set([401, 402, 403, 404]);

interface Entry {
  reason: string;
  until: number;
}

const deadRungs = new Map<string, Entry>();
const deadTiers = new Map<string, Entry>();

/** Is this failure worth remembering across turns? */
export function isHardFailure({
  spendLimit,
  status,
}: {
  /** The failure matched the provider's out-of-budget message. */
  spendLimit: boolean;
  status: number | undefined;
}): boolean {
  return spendLimit || (status !== undefined && HARD_STATUSES.has(status));
}

export function markRungDead({
  key,
  now = Date.now(),
  reason,
}: {
  key: string;
  now?: number;
  reason: string;
}): void {
  deadRungs.set(key, { reason, until: now + DEAD_FOR_MS });
}

/** A whole provider (every rung behind one budget) is out, e.g. Hack Club. */
export function markTierDead({
  now = Date.now(),
  provider,
  reason,
}: {
  now?: number;
  provider: string;
  reason: string;
}): void {
  deadTiers.set(provider, { reason, until: now + DEAD_FOR_MS });
}

/** A rung just answered: whatever was remembered about it (or its tier) is stale. */
export function markAlive({
  key,
  provider,
}: {
  key: string;
  provider: string;
}): void {
  deadRungs.delete(key);
  deadTiers.delete(provider);
}

function live(map: Map<string, Entry>, now: number): string[] {
  const out: string[] = [];
  for (const [key, entry] of map) {
    if (entry.until > now) {
      out.push(key);
    } else {
      map.delete(key);
    }
  }
  return out;
}

/** What a new turn should start past: dead rung keys and dead providers. */
export function cachedDeadness(now = Date.now()): {
  providers: string[];
  rungs: string[];
} {
  return { providers: live(deadTiers, now), rungs: live(deadRungs, now) };
}

// A person's own model that an upstream is rate-limiting. Unlike kyto's rungs
// a 429 IS remembered here, briefly, per person: an OpenRouter `:free` model in
// a shared pool 429'd nine times in a day for one person, each turn led with it
// again and threw minutes of tool work away when it died (#370). It still runs,
// just after kyto's chain instead of before it, until the cooldown passes.
// Longer each time in a row (owner's call 2026-12-23): at a flat 10 minutes one
// person's free model led again as soon as it lapsed, and died again, for days.
const MINUTE_MS = 60 * 1000;
const OWN_COOLING_STEPS_MS = [10 * MINUTE_MS, 60 * MINUTE_MS, 360 * MINUTE_MS];
const coolingOwn = new Map<string, Entry>();
// Rate limits in a row per person and rung, cleared by a turn it answered.
const ownStrikes = new Map<string, number>();
const RATE_LIMITED =
  /rate.?limit|overloaded|too many requests|temporarily unavailable/iu;

/** Is this own-key failure a rate limit worth cooling the rung down for? */
export function isRateLimited({
  errorText,
  status,
}: {
  errorText: string;
  status: number | undefined;
}): boolean {
  return status === 429 || RATE_LIMITED.test(errorText);
}

export function markOwnCooling({
  key,
  now = Date.now(),
  reason,
  userId,
}: {
  key: string;
  now?: number;
  reason: string;
  userId: string;
}): void {
  const entry = `${userId}|${key}`;
  // Still cooling: it only ran because kyto's own chain had failed.
  if ((coolingOwn.get(entry)?.until ?? 0) > now) {
    return;
  }
  const strikes = ownStrikes.get(entry) ?? 0;
  ownStrikes.set(entry, strikes + 1);
  coolingOwn.set(entry, {
    reason,
    until:
      now + (OWN_COOLING_STEPS_MS[strikes] ?? OWN_COOLING_STEPS_MS.at(-1) ?? 0),
  });
}

/** Their own rung answered a whole turn: the next rate limit starts over. */
export function markOwnHealthy({
  key,
  userId,
}: {
  key: string;
  userId: string;
}): void {
  coolingOwn.delete(`${userId}|${key}`);
  ownStrikes.delete(`${userId}|${key}`);
}

/** The attempt keys of this person's own rungs that are cooling down. */
export function coolingOwnKeys({
  now = Date.now(),
  userId,
}: {
  now?: number;
  userId: string;
}): string[] {
  const prefix = `${userId}|`;
  return live(coolingOwn, now)
    .filter((entry) => entry.startsWith(prefix))
    .map((entry) => entry.slice(prefix.length));
}

/** Forget everything (every rung was dead, so the cache must not strand a turn). */
export function clearFallbackCache(): void {
  deadRungs.clear();
  deadTiers.clear();
  coolingOwn.clear();
  ownStrikes.clear();
}
