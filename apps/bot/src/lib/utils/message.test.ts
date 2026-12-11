import { describe, expect, test } from 'bun:test';
import type { Message } from '@/harness/types';
import { isHiddenFromBot, pingsGroup } from '@/lib/utils/message';

function message(text: string): Message {
  return {
    attachments: [],
    author: { userId: 'U1', userName: 'someone' },
    id: '1.0',
    isMention: false,
    metadata: {},
    raw: { text },
    text,
    threadId: 'slack:C1:1.0',
  };
}

describe('isHiddenFromBot', () => {
  test('hides a message starting with ##', () => {
    expect(isHiddenFromBot(message('## im here'))).toBe(true);
    expect(isHiddenFromBot(message('<@U0BD3555UCQ> ##lol'))).toBe(true);
  });

  test('hides ## wrapped in Slack formatting', () => {
    expect(isHiddenFromBot(message('~## i wonder who did it~'))).toBe(true);
    expect(isHiddenFromBot(message('*## loud aside*'))).toBe(true);
    expect(isHiddenFromBot(message('_~##lol~_'))).toBe(true);
    expect(isHiddenFromBot(message('~not hidden~ ##'))).toBe(false);
  });

  test('hides ## that Slack turned into a channel link', () => {
    expect(isHiddenFromBot(message('#<#G0123ABCDE9>'))).toBe(true);
    expect(isHiddenFromBot(message('#<#C0B7QEK0MQB|general> hi'))).toBe(true);
  });

  test('keeps a plain channel link and a heading further down', () => {
    expect(isHiddenFromBot(message('<#C0B7QEK0MQB> is where'))).toBe(false);
    expect(isHiddenFromBot(message('#1 thing'))).toBe(false);
    expect(isHiddenFromBot(message('hi\n## heading'))).toBe(false);
  });
});

describe('RFC 2i asides', () => {
  test(';; and aside ## (any case) hide a message, after whitespace or mentions', () => {
    expect(isHiddenFromBot(message(';; talking about kyto'))).toBe(true);
    expect(isHiddenFromBot(message('aside ## hi'))).toBe(true);
    expect(isHiddenFromBot(message('ASIDE ## hi'))).toBe(true);
    expect(isHiddenFromBot(message('\t ;;x'))).toBe(true);
    expect(isHiddenFromBot(message('<@U0BD3555UCQ> ;; no'))).toBe(true);
    expect(isHiddenFromBot(message('<@U0BD3555UCQ> aside ## no'))).toBe(true);
  });

  test('#### is hidden only because it starts with ##', () => {
    expect(isHiddenFromBot(message('#### not a heading'))).toBe(true);
  });

  test('similar-looking text is not hidden', () => {
    expect(isHiddenFromBot(message('a ;; b'))).toBe(false);
    expect(isHiddenFromBot(message('aside: hi'))).toBe(false);
    expect(isHiddenFromBot(message('asides ## hi'))).toBe(false);
    expect(isHiddenFromBot(message('; hi'))).toBe(false);
  });
});

describe('pingsGroup', () => {
  test('a usergroup, @here, @channel or @everyone ping', () => {
    expect(pingsGroup(message('<!subteam^S0123|design> thoughts?'))).toBe(true);
    expect(pingsGroup(message('<!subteam^S0123> thoughts?'))).toBe(true);
    expect(pingsGroup(message('<!here> lunch'))).toBe(true);
    expect(pingsGroup(message('<!channel|@channel> lunch'))).toBe(true);
    expect(pingsGroup(message('hey <!everyone>'))).toBe(true);
  });

  test('a person or kyto is not a group', () => {
    expect(pingsGroup(message('<@U0BD3555UCQ> hi'))).toBe(false);
    expect(pingsGroup(message('<#C0123|general> is busy'))).toBe(false);
    expect(pingsGroup(message('<!date^1392734382^{date}|Feb 18>'))).toBe(false);
  });
});
