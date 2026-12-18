import { describe, expect, test } from 'bun:test';
import type { ModelAttempt } from '@repo/ai';
import { createAttemptRouter } from '@/lib/agent/attempt-router';
import { attemptKey } from '@/lib/agent/routing';

const attempt = (provider: string, model: string): ModelAttempt => ({
  apiKey: 'k',
  baseURL: `https://${provider}.example/v1`,
  model,
  provider,
});
const primary = attempt('hackclub', 'luna');
const glm = attempt('hackclub', 'glm');
const gemini = attempt('gemini', 'flash');
const own = attempt('byok', 'mine');
const strong = attempt('hackclub', 'kimi');
const gateway = attempt('vercel', 'deepseek');

const router = (
  overrides: Partial<Parameters<typeof createAttemptRouter>[0]> = {}
) =>
  createAttemptRouter({
    cached: { providers: [], rungs: [] },
    codingWork: () => false,
    fallback: [glm, gateway, gemini],
    gateway,
    hackclubProvider: 'hackclub',
    primary,
    routing: { own: [], ownFirst: false },
    lead: undefined,
    ...overrides,
  });

describe('createAttemptRouter', () => {
  test('primary first, then the fallback queue, skipping what failed', () => {
    const walk = router();
    const first = walk.next();
    expect(first?.model).toBe('luna');
    if (first) {
      walk.markFailed(first);
    }
    expect(walk.next()?.model).toBe('glm');
  });

  test('a spend limit writes off every Hack Club rung, onto the gateway', () => {
    const walk = router();
    walk.next();
    walk.markSpendLimit('daily limit reached');
    expect(walk.next()?.provider).toBe('vercel');
    expect(walk.budgetExhausted).toBe(true);
    expect(walk.spendLimitMessage).toBe('daily limit reached');
  });

  test('one proxy failure marks Hack Club down', () => {
    const walk = router();
    walk.next();
    walk.markHackclubFailure();
    expect(walk.next()?.provider).toBe('vercel');
  });

  test('model faults on every Hack Club rung skip the gateway for Gemini', () => {
    const walk = router();
    for (const rung of [walk.next(), walk.next()]) {
      expect(rung?.provider).toBe('hackclub');
      if (rung) {
        walk.markFailed(rung);
      }
    }
    expect(walk.next()?.provider).toBe('gemini');
  });

  test('coding work goes to the gateway first, then the rest of the chain', () => {
    const walk = router({ codingWork: () => true });
    const first = walk.next();
    expect(first?.provider).toBe('vercel');
    if (first) {
      walk.markFailed(first);
    }
    expect(walk.next()?.model).toBe('luna');
  });

  test('coding work flagged mid-turn moves off Hack Club', () => {
    let coding = false;
    const walk = router({ codingWork: () => coding });
    expect(walk.next()?.model).toBe('luna');
    coding = true;
    expect(walk.next()?.provider).toBe('vercel');
  });

  test('coding work never retries a gateway remembered dead', () => {
    const walk = router({
      cached: { providers: [], rungs: [attemptKey(gateway)] },
      codingWork: () => true,
    });
    expect(walk.next()?.model).toBe('luna');
  });

  test('a sticky upgrade leads, then the primary', () => {
    const walk = router({ lead: strong });
    const first = walk.next();
    expect(first?.model).toBe('kimi');
    if (first) {
      walk.markFailed(first);
    }
    expect(walk.next()?.model).toBe('luna');
  });

  test('a failed own key always continues on GLM, then the shared chain', () => {
    const walk = router({
      ownFallback: glm,
      routing: { own: [own], ownFirst: true },
    });
    expect(walk.next()?.model).toBe('mine');
    const fallback = walk.next();
    expect(fallback?.model).toBe('glm');
    if (fallback) {
      walk.markFailed(fallback);
    }
    expect(walk.next()?.model).toBe('luna');
  });

  test('a rate-limited own key cools down: kyto leads, it is still tried last (#370)', () => {
    const walk = router({
      coolingOwn: [attemptKey(own)],
      routing: { own: [own], ownFirst: true },
    });
    const seen: string[] = [];
    for (let next = walk.next(); next; next = walk.next()) {
      seen.push(next.model);
      walk.markFailed(next);
    }
    expect(seen[0]).not.toBe('mine');
    expect(seen.at(-1)).toBe('mine');
  });

  test('shared-first uses own attempts as the last resort', () => {
    const walk = router({
      cached: {
        providers: ['hackclub'],
        rungs: [attemptKey(gemini), attemptKey(gateway)],
      },
      routing: { own: [own], ownFirst: false },
    });
    expect(walk.next()?.model).toBe('mine');
  });

  test('coding work on an own key takes it first, then the gateway', () => {
    const walk = router({
      codingWork: () => true,
      routing: { own: [own], ownFirst: false },
    });
    expect(walk.next()?.model).toBe('mine');
    expect(walk.next()?.provider).toBe('vercel');
  });

  test('resetting cached deadness walks from the top again', () => {
    const walk = router({ cached: { providers: ['hackclub'], rungs: [] } });
    expect(walk.next()?.provider).toBe('vercel');
    walk.resetCachedDeadness();
    expect(walk.next()?.model).toBe('luna');
  });
});
