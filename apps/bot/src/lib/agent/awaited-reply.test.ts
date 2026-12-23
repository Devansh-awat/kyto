import { describe, expect, test } from 'bun:test';
import type { Message } from '@/harness/types';
import {
  asksSomething,
  forgetAwaited,
  isAwaitedReply,
  noteReply,
} from './awaited-reply';

const THREAD = 'slack:C1:1.0';
const MINUTE = 60_000;
const message = (userId: string, text = 'the second one') =>
  ({
    author: { userId, userName: userId },
    raw: { text },
    text,
    threadId: THREAD,
  }) as unknown as Message;
const reply = (text: string) =>
  noteReply({
    asUserAccount: false,
    now: 0,
    reply: text,
    threadId: THREAD,
    userId: 'U1',
  });
const heard = (from: Message, now = MINUTE, asUserAccount = false) =>
  isAwaitedReply({ asUserAccount, message: from, now, selfIds: ['UKYTO'] });

describe('an unpinged answer to kyto’s own question (#400)', () => {
  test('is heard from the person it asked, for half an hour', () => {
    reply('do you want the first or the second one?');
    expect(heard(message('U1'))).toBe(true);
    expect(heard(message('U2'))).toBe(false);
    expect(heard(message('U1'), MINUTE, true)).toBe(false);
    expect(heard(message('U1'), 31 * MINUTE)).toBe(false);
  });

  test('not when it is said to somebody else', () => {
    reply('which one?');
    expect(heard(message('U1', '<@U2> what do you think'))).toBe(false);
    expect(heard(message('U1', '<@UKYTO> the first'))).toBe(true);
  });

  test('the next reply decides again, and leaving ends it', () => {
    reply('which one?');
    reply('done, it is live.');
    expect(heard(message('U1'))).toBe(false);
    reply('which one?');
    forgetAwaited(THREAD);
    expect(heard(message('U1'))).toBe(false);
  });
});

test('a question mark in a link asks nothing', () => {
  expect(asksSomething('it is at https://example.com/a?b=c')).toBe(false);
  expect(asksSomething('want me to *ship it?*')).toBe(true);
  expect(asksSomething('which one? (source: the docs)')).toBe(true);
});
