import { describe, expect, test } from 'bun:test';
import type { Message, PostContent } from '@/harness/types';
import {
  claimSharedCapNotice,
  refuseCappedTurn,
} from '@/lib/shared-cap-notice';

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

const NOW = new Date('2026-12-29T03:16:27Z');

function message({ id, text = 'hi' }: { id: string; text?: string }): Message {
  return {
    attachments: [],
    author: { userId: 'U1', userName: 'U1' },
    id,
    isMention: false,
    metadata: { dateSent: NOW },
    raw: {},
    text,
    threadId: 'T',
  };
}

function fakes({ id, failing = false }: { id: string; failing?: boolean }) {
  const state = { failing };
  const ephemerals: string[] = [];
  const posts: unknown[] = [];
  const held: { id: string; note: string; wakeAt: Date }[] = [];
  return {
    ephemerals,
    held,
    hold: (wake: { id: string; note: string; wakeAt: Date }) => {
      held.push(wake);
      return Promise.resolve();
    },
    posts,
    state,
    thread: {
      id,
      post: (post: string | PostContent) => {
        if (state.failing) {
          return Promise.reject(new Error('channel_not_found'));
        }
        posts.push(post);
        return Promise.resolve({
          delete: () => Promise.resolve(),
          id: '1',
          raw: {},
          threadId: id,
        });
      },
      postEphemeral: (_user: unknown, text: string) => {
        if (state.failing) {
          return Promise.reject(new Error('channel_not_found'));
        }
        ephemerals.push(text);
        return Promise.resolve({ delivery: 'ephemeral' as const });
      },
    },
  };
}

describe('refuseCappedTurn', () => {
  test('a person who writes is told every time, even after a held notice', async () => {
    const { ephemerals, held, hold, thread } = fakes({ id: 'R1' });
    const base = { asUserAccount: false, hold, now: NOW, thread };
    await refuseCappedTurn({
      ...base,
      message: message({ id: 'subagent-report-sub-1-1' }),
    });
    await refuseCappedTurn({ ...base, message: message({ id: '1798.1' }) });
    await refuseCappedTurn({ ...base, message: message({ id: '1798.2' }) });
    expect(ephemerals).toHaveLength(3);
    expect(held).toHaveLength(1);
  });

  test('reports are held under one wake after the reset, with one notice', async () => {
    const { ephemerals, held, hold, thread } = fakes({ id: 'R2' });
    for (const job of ['subagent-report-sub-1-1', 'process-report-1-bg-1-1']) {
      // biome-ignore lint/performance/noAwaitInLoops: one after another is what it tests.
      await refuseCappedTurn({
        asUserAccount: false,
        hold,
        message: message({ id: job, text: `report of ${job}` }),
        now: NOW,
        thread,
      });
    }
    expect(ephemerals).toHaveLength(1);
    expect(new Set(held.map(({ id }) => id)).size).toBe(1);
    expect(held[1]?.note).toContain('report of process-report-1-bg-1-1');
    expect(held[0]?.wakeAt.toISOString()).toBe('2026-12-30T00:01:00.000Z');
  });

  test('the user account posts the notice itself', async () => {
    const { ephemerals, hold, posts, thread } = fakes({ id: 'R3' });
    await refuseCappedTurn({
      asUserAccount: true,
      hold,
      message: message({ id: '1798.1' }),
      now: NOW,
      thread,
    });
    expect(ephemerals).toHaveLength(0);
    expect(posts).toEqual([expect.objectContaining({ fromUserAccount: true })]);
  });

  test('a notice Slack refused is tried again on the next report', async () => {
    const { ephemerals, hold, state, thread } = fakes({
      failing: true,
      id: 'R4',
    });
    const report = {
      asUserAccount: false,
      hold,
      message: message({ id: 'subagent-report-sub-1-1' }),
      now: NOW,
      thread,
    };
    await refuseCappedTurn(report);
    state.failing = false;
    await refuseCappedTurn(report);
    expect(ephemerals).toHaveLength(1);
  });

  test('work that could not be saved is not promised', async () => {
    const { ephemerals, thread } = fakes({ id: 'R5' });
    await refuseCappedTurn({
      asUserAccount: false,
      hold: () => Promise.reject(new Error('db down')),
      message: message({ id: 'subagent-report-sub-1-1' }),
      now: NOW,
      thread,
    });
    expect(ephemerals).toHaveLength(1);
    expect(ephemerals[0]).not.toContain('saved');
  });
});
