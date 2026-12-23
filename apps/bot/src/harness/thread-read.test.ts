import { describe, expect, spyOn, test } from 'bun:test';
import { createLogger } from '@repo/logging/logger';
import { SlackHarness } from './harness';

const logger = await createLogger({ isProduction: true, logLevel: 'error' });

// Slack's paging as measured on 2026-12-23: the newest page first, each page
// oldest-first inside and led by the thread's first message.
function fakeThread(replies: number) {
  const harness = new SlackHarness({ botToken: 'xoxb-test', logger });
  spyOn(harness.webClient.users, 'info').mockResolvedValue({ ok: true });
  const message = (index: number) => ({
    text: `m${index}`,
    thread_ts: '1000.000000',
    ts: `${1000 + index}.000000`,
    user: 'U1',
  });
  let calls = 0;
  spyOn(harness.webClient.conversations, 'replies').mockImplementation(
    (args) => {
      calls += 1;
      const limit = args?.limit ?? 1000;
      const inside = Array.from({ length: replies }, (_, index) =>
        message(index + 1)
      ).filter(
        ({ ts }) =>
          Number(ts) > Number(args?.oldest ?? 0) &&
          Number(ts) <= Number(args?.latest ?? Number.POSITIVE_INFINITY)
      );
      const end = inside.length - Number(args?.cursor ?? 0);
      const start = Math.max(0, end - limit);
      return Promise.resolve({
        messages: [message(0), ...inside.slice(start, end)],
        ok: true,
        response_metadata: {
          next_cursor: start > 0 ? String(inside.length - start) : '',
        },
      });
    }
  );
  const texts = async (options: Parameters<SlackHarness['fetchMessages']>[1]) =>
    (await harness.fetchMessages('slack:C1:1000.000000', options)).messages.map(
      ({ text }) => text
    );
  return { calls: () => calls, harness, texts };
}

describe('reading a long thread (#84)', () => {
  test('the newest messages, in one call, under the first one', async () => {
    const { calls, texts } = fakeThread(500);
    expect(await texts({ limit: 3 })).toEqual(['m0', 'm498', 'm499', 'm500']);
    expect(calls()).toBe(1);
  });

  test('every page, in order', async () => {
    const { calls, texts } = fakeThread(2500);
    const all = await texts({ limit: 5000, maxPages: 5 });
    expect(all).toEqual(
      Array.from({ length: 2501 }, (_, index) => `m${index}`)
    );
    expect(calls()).toBe(3);
  });

  test('a cursor left over means older messages were not read', async () => {
    const { harness } = fakeThread(50);
    const page = await harness.fetchMessages('slack:C1:1000.000000', {
      limit: 10,
    });
    expect(page.nextCursor).toBeDefined();
    const older = await harness.fetchMessages('slack:C1:1000.000000', {
      cursor: page.nextCursor,
      limit: 10,
    });
    expect(older.messages.at(-1)?.text).toBe('m40');
  });

  test('only what is inside the bounds', async () => {
    const { texts } = fakeThread(100);
    expect(
      await texts({ latest: '1012.000000', oldest: '1009.000000' })
    ).toEqual(['m0', 'm10', 'm11', 'm12']);
  });
});
