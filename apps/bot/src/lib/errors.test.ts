import { describe, expect, test } from 'bun:test';
import { agentErrorMessage, timeUntilUtcMidnight } from '@/lib/errors';

describe('timeUntilUtcMidnight', () => {
  test("counts to Hack Club's UTC reset, not London's, in summer time", () => {
    // 22:30 UTC is 23:30 in London (BST): London midnight would say 0h 30m.
    expect(timeUntilUtcMidnight(new Date('2026-10-14T22:30:00Z'))).toEqual({
      hours: 1,
      minutes: 30,
    });
  });

  test('rounds a part-minute up and rolls over at midnight', () => {
    expect(timeUntilUtcMidnight(new Date('2026-10-14T13:12:30Z'))).toEqual({
      hours: 10,
      minutes: 48,
    });
    expect(timeUntilUtcMidnight(new Date('2026-10-15T00:00:00Z'))).toEqual({
      hours: 24,
      minutes: 0,
    });
  });
});

describe('agentErrorMessage', () => {
  test("a crash in kyto's own code is called a bug, not a model outage", () => {
    const text = agentErrorMessage({
      error: new TypeError(
        "Cannot read properties of undefined (reading 'id')"
      ),
    });
    expect(text).toContain('something broke on my side (TypeError)');
  });

  test('a dropped connection is still a model failure', () => {
    const text = agentErrorMessage({ error: new TypeError('fetch failed') });
    expect(text).not.toContain('broke on my side');
  });

  test('rate limits say to wait a few minutes', () => {
    const text = agentErrorMessage({
      error: new Error('429 Too Many Requests'),
    });
    expect(text).toContain('rate-limited');
  });
});
