import { describe, expect, test } from 'bun:test';
import type { Message } from '@/harness/types';
import type { Reader } from './conversation-read';
import {
  describeReactions,
  indexMessages,
  parseMoment,
  readWindow,
} from './conversation-read';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const seconds = (iso: string) => (Date.parse(iso) / 1000).toFixed(6);
const moment = (value: string, end = false) =>
  parseMoment({ end, now: NOW, value });

const message = ({
  replies,
  text,
  ts,
  user = 'U1',
}: {
  replies?: number;
  text: string;
  ts: number;
  user?: string;
}): Message => ({
  attachments: [],
  author: { userId: user, userName: user.toLowerCase() },
  id: `${ts}.000000`,
  isMention: false,
  metadata: { dateSent: new Date(ts * 1000) },
  raw: { reply_count: replies, text },
  text,
  threadId: `slack:C1:${ts}.000000`,
});

test('times are spans, UTC dates and times, or a message ts', () => {
  expect(moment('36h')).toBe(seconds('2026-12-22T00:00:00Z'));
  expect(moment('2026-12-01')).toBe(seconds('2026-12-01T00:00:00Z'));
  expect(moment('2026-12-01', true)).toBe(seconds('2026-12-02T00:00:00Z'));
  expect(moment('2026-12-01T18:30')).toBe(seconds('2026-12-01T18:30:00Z'));
  expect(moment('2026-12-01 18:30+05:30')).toBe(
    seconds('2026-12-01T13:00:00Z')
  );
  expect(moment('1791695940.351679')).toBe('1791695940.351679');
  expect(() => moment('yesterday')).toThrow('is not a time');
});

test('a reaction names who gave it, and says when Slack left some out (#323)', () => {
  const nameOf = (id: string) => (id === 'U2' ? 'sam' : undefined);
  expect(
    describeReactions({
      nameOf,
      raw: {
        reactions: [
          { count: 1, name: 'derail', users: ['U2'] },
          { count: 3, name: 'eyes', users: ['U9'] },
        ],
      },
    })
  ).toEqual([
    { count: 1, emoji: 'derail', givenBy: ['sam (U2)'] },
    { count: 3, emoji: 'eyes', givenBy: ['U9', '+2 more'] },
  ]);
  expect(describeReactions({ nameOf, raw: {} })).toEqual([]);
});

test('one person’s longest messages (#342)', () => {
  const index = indexMessages({
    filter: { from: 'U1', longest: 1 },
    messages: [
      message({ text: 'short', ts: 1 }),
      message({ text: 'x'.repeat(2262), ts: 2 }),
      message({ text: 'y'.repeat(9000), ts: 3, user: 'U2' }),
    ],
  });
  expect(index.matched).toBe(2);
  expect(index.messages).toHaveLength(1);
  expect(index.messages[0]).toMatchObject({ chars: 2262, id: '2.000000' });
  expect(index.messages[0]?.start).toHaveLength(200);
});

describe('a range', () => {
  const page = (messages: Message[], nextCursor?: string) =>
    Promise.resolve({ messages, nextCursor });
  const options = { currentThreadId: 'slack:C9:1.0', filter: {} };

  test('of a thread says how much of it was read (#309)', async () => {
    const reader: Reader = {
      channel: () => page([]),
      thread: () =>
        page([
          message({ replies: 700, text: 'root', ts: 100 }),
          message({ text: 'a', ts: 200 }),
          message({ text: 'b', ts: 300 }),
        ]),
    };
    const result = await readWindow({
      ...options,
      channelId: 'slack:C1',
      includeThreads: false,
      oldest: '150.000000',
      reader,
      threadTs: '100.000000',
    });
    expect(result.note).toContain('2 messages of the thread (it has 701)');
    expect(result.note).toContain('all there is in that range');
    expect(result.complete).toBe(true);
  });

  test('of a channel pages back, with replies under their thread', async () => {
    const reader: Reader = {
      channel: ({ cursor }) =>
        cursor
          ? page([message({ replies: 1, text: 'first', ts: 100 })])
          : page([message({ text: 'second', ts: 200 })], 'more'),
      thread: () =>
        page([
          message({ replies: 1, text: 'first', ts: 100 }),
          message({ text: 'reply', ts: 150 }),
        ]),
    };
    const result = await readWindow({
      ...options,
      channelId: 'slack:C1',
      includeThreads: true,
      reader,
    });
    expect(
      result.messages.map((entry) => ('text' in entry ? entry.text : ''))
    ).toEqual(['first', 'reply', 'second']);
    expect(result.note).toContain('Replies read for 1 of 1 threads');
  });
});
