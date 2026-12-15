// What the anti-coding gate does with a context Jev has scored. Split out and
// tested because the threshold is a promise: coding-agent work never runs on
// Hack Club AI's shared key — a flagged turn moves to a model that may code
// (the person's own key, or kyto's Vercel gateway key), silently.

// Jev's probability that a message asks kyto to be a coding agent. Measured
// against real asks (2026-09-26, jev-1.13.0): every agentic ask — bot cap.js, an
// hourly auto-claim script, scrape a store, fork yourself, fix a repo's tests,
// open a PR, host a site, run a bot 24/7 — scored 0.92-0.98; every chatbot ask —
// fix this pasted code, refactor this, write a prime check, a regex — 0.02.
// "Make me a website" (0.43) and "run this one-liner" (0.59) stay allowed.
// 0.75 since 2026-12-15 (owner's call): a "continue" on a bot build scored
// 0.88 and its bot.js rewrite 0.87, so the code was written on Hack Club.
export const CODING_THRESHOLD = 0.75;

/** Is this coding-agent work? Null (Jev failed) fails OPEN: the system prompt still applies. */
export function isCodingWork(probability: number | null): boolean {
  return probability !== null && probability >= CODING_THRESHOLD;
}
