import { describe, expect, test } from 'bun:test';
import { claimSharedCapNotice } from '@/lib/shared-cap-notice';

describe('claimSharedCapNotice', () => {
  test('posts once per person per conversation per UTC day', () => {
    const morning = new Date('2026-12-29T03:18:00Z');
    const evening = new Date('2026-12-29T23:59:00Z');
    const nextDay = new Date('2026-12-30T00:01:00Z');
    expect(
      claimSharedCapNotice({ threadId: 'T1', userId: 'U1', now: morning })
    ).toBe(true);
    expect(
      claimSharedCapNotice({ threadId: 'T1', userId: 'U1', now: evening })
    ).toBe(false);
    expect(
      claimSharedCapNotice({ threadId: 'T1', userId: 'U1', now: nextDay })
    ).toBe(true);
  });

  test('another thread or person gets its own notice', () => {
    const now = new Date('2026-12-29T12:00:00Z');
    expect(claimSharedCapNotice({ threadId: 'T2', userId: 'U1', now })).toBe(
      true
    );
    expect(claimSharedCapNotice({ threadId: 'T2', userId: 'U2', now })).toBe(
      true
    );
  });
});
