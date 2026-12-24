import { expect, test } from 'bun:test';
import { byChannel } from './read-user-activity';

const post = (at: number, over: object = {}) => ({
  channelId: 'C1',
  channelName: 'lounge',
  isPrivate: false,
  text: 'hi',
  ts: `17980000${String(at).padStart(2, '0')}.000100`,
  ...over,
});

test('groups by channel, busiest first, oldest message first', () => {
  const { channels, cut } = byChannel([
    post(3),
    post(1, { text: 'first\n\nline', threadTs: '1797000000.000100' }),
    post(2, { channelId: 'G2', channelName: 'secret', isPrivate: true }),
  ]);
  expect(cut).toBe(500);
  expect(channels.map(({ channel, count }) => [channel, count])).toEqual([
    ['#lounge (C1)', 2],
    ['#secret (G2)', 1],
  ]);
  expect(channels[1]?.isPrivate).toBe(true);
  expect(channels[0]?.messages[0]).toEndWith(
    '1798000001.000100 [in thread 1797000000.000100]: first line'
  );
});

test('a very busy range is cut shorter instead of overflowing', () => {
  const many = Array.from({ length: 900 }, (_, at) =>
    post(at, { text: 'x'.repeat(400), ts: `${1_798_000_000 + at}.000100` })
  );
  const { channels, cut } = byChannel(many);
  expect(cut).toBeLessThan(120);
  expect(channels[0]?.messages).toHaveLength(900);
});
