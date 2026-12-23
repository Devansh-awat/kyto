import { beforeEach, describe, expect, test } from 'bun:test';
import {
  cachedDeadness,
  clearFallbackCache,
  coolingOwnKeys,
  isHardFailure,
  markAlive,
  markOwnCooling,
  markOwnHealthy,
  markRungDead,
  markTierDead,
} from './fallback-cache';

beforeEach(() => clearFallbackCache());

describe('isHardFailure', () => {
  test('auth, missing model and out-of-money are hard', () => {
    for (const status of [401, 402, 403, 404]) {
      expect(isHardFailure({ spendLimit: false, status })).toBe(true);
    }
    expect(isHardFailure({ spendLimit: true, status: 429 })).toBe(true);
  });

  test('rate limits, gateway errors and model faults are not', () => {
    for (const status of [429, 500, 502, 503, 504, undefined]) {
      expect(isHardFailure({ spendLimit: false, status })).toBe(false);
    }
  });
});

describe('the cache', () => {
  test('a dead rung is skipped until it expires', () => {
    markRungDead({ key: 'hackclub:a', now: 0, reason: '404' });
    expect(cachedDeadness(1000).rungs).toEqual(['hackclub:a']);
    expect(cachedDeadness(31 * 60 * 1000).rungs).toEqual([]);
  });

  test('a dead tier is remembered separately from its rungs', () => {
    markTierDead({ now: 0, provider: 'hackclub', reason: 'spend limit' });
    expect(cachedDeadness(1).providers).toEqual(['hackclub']);
  });

  test('an answer clears both the rung and its tier', () => {
    markRungDead({ key: 'hackclub:a', now: 0, reason: '404' });
    markTierDead({ now: 0, provider: 'hackclub', reason: 'spend' });
    markAlive({ key: 'hackclub:a', provider: 'hackclub' });
    expect(cachedDeadness(1)).toEqual({ providers: [], rungs: [] });
  });
});

describe("a person's own rate-limited rung (#370)", () => {
  const minutes = (count: number) => count * 60 * 1000;
  const cool = (now: number) =>
    markOwnCooling({ key: 'own:glm', now, reason: '429', userId: 'U1' });
  const isCooling = (now: number) =>
    coolingOwnKeys({ now, userId: 'U1' }).length > 0;

  test('rests longer each time in a row', () => {
    cool(0);
    expect(isCooling(minutes(9))).toBe(true);
    expect(isCooling(minutes(11))).toBe(false);
    cool(minutes(11));
    expect(isCooling(minutes(70))).toBe(true);
    expect(isCooling(minutes(72))).toBe(false);
    cool(minutes(72));
    expect(isCooling(minutes(72 + 359))).toBe(true);
    expect(isCooling(minutes(72 + 361))).toBe(false);
    cool(minutes(500));
    expect(isCooling(minutes(500 + 359))).toBe(true);
  });

  test('a failure while it is already resting is not another strike', () => {
    cool(0);
    cool(minutes(5));
    expect(isCooling(minutes(11))).toBe(false);
    cool(minutes(11));
    expect(isCooling(minutes(70))).toBe(true);
    expect(isCooling(minutes(72))).toBe(false);
  });

  test('answering a turn starts it over', () => {
    cool(0);
    markOwnHealthy({ key: 'own:glm', userId: 'U1' });
    expect(isCooling(minutes(1))).toBe(false);
    cool(minutes(20));
    expect(isCooling(minutes(31))).toBe(false);
  });
});
